// Eye control: webcam gaze tracking + "click where I look" with a foot tap (or by holding your gaze).
// MediaPipe's Face Landmarker (lazy-loaded from jsDelivr, model from Google's model storage) finds the irises, the eyelids,
// eye-direction scores and the 3D head pose in every frame. The video never leaves the page. A small ridge regression,
// fitted here from your calibration, turns those numbers into a point on the screen.
// Talks to the page only through window.EMG and the 'emgtap' window event.
(()=>{
"use strict";
const $=id=>document.getElementById(id);
const EMG=()=>window.EMG;
const VER='0.10.14', BASE=`https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VER}`;
const MODEL_URL='https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
const CLICKABLE='button, input[type=checkbox], select, .eye-target, [role=button]';
const pct=(x,y)=>({x:x/100,y:y/100});
// 13 points: the 9-point grid plus 4 inner points, ordered as a snake so the eyes never jump far between dots
const CAL_PTS=[[7,9],[50,9],[93,9],[71,30],[29,30],[7,50],[50,50],[93,50],[71,70],[29,70],[7,91],[50,91],[93,91]].map(p=>pct(...p));
const CHECK_PTS=[[30,28],[72,34],[50,56],[26,74],[74,72]].map(p=>pct(...p));   // never used for fitting before they are scored
const TOUCH_PTS=[[50,50],[15,18],[85,18],[85,82],[15,82]].map(p=>pct(...p));
const SETTLE=750, WANT=24, MIN_GOOD=8, DOT_MAX=3200, HEAD_MS=8000;
const MODELKEY='emgPosture.eyeModel2';

const S={running:false,loading:false,lm:null,video:null,stream:null,raf:0,vt:-1,sm:null,raw:null,feat:null,frames:0,fps:0,model:null,groups:null,acc:null,bias:{x:0,y:0},
  calib:null,hover:null,test:null,lastRead:0,lastFace:0,lost:false,med:[],fx:null,fy:null,jump:null,lastPick:0,hist:[],r:90,cands:[],best:null,lastBest:null,
  dwell:{el:null,t0:0},lastDwellClick:0,forceDwell:false,candEls:new Set(),blink:false,blinkBase:0.1,blinkT0:0,blinkAt:-1e9,head:null,prevHead:null,headSpd:0,
  rej:0,cond:{},quality:{score:100,tips:[]}};
const median=a=>{ const b=[...a].sort((x,y)=>x-y), n=b.length; return n%2?b[n>>1]:(b[n/2-1]+b[n/2])/2; };
const mean=a=>a.reduce((s,v)=>s+v,0)/a.length;
function msg(t,err){ const m=$('eyMsg'); m.textContent=t; m.classList.toggle('err',!!err); }

/* One-Euro filter: heavy smoothing while the eyes rest on something, almost no lag while they move. */
class OneEuro{
  constructor(){ this.px=null; this.pr=null; this.dx=0; this.pt=0; }
  static a(c,dt){ const tau=1/(2*Math.PI*c); return 1/(1+tau/dt); }
  reset(){ this.px=null; }
  step(v,t,minC,beta){
    if(this.px==null){ this.px=v; this.pr=v; this.dx=0; this.pt=t; return v; }
    const dt=Math.max(0.004,Math.min(0.25,(t-this.pt)/1000)); this.pt=t;
    this.dx+=OneEuro.a(1,dt)*((v-this.pr)/dt-this.dx); this.pr=v;
    this.px+=OneEuro.a(minC+beta*Math.abs(this.dx),dt)*(v-this.px); return this.px;
  }
}
S.fx=new OneEuro(); S.fy=new OneEuro();
function resetFilter(){ S.fx.reset(); S.fy.reset(); S.med=[]; S.hist=[]; S.jump=null; }

/* ---------- features from the face ---------- */
const FEAT=['iris across','iris up/down','eye-look across','eye-look up/down','eye opening','upper lid','head yaw','head pitch','head roll','head x','head y','head distance'];
// The smallest spread each feature is scaled by. Without a floor, a head that barely moved during calibration would turn
// camera noise in the head numbers into large cursor movements.
const FLOOR=[0.015,0.012,0.08,0.08,0.03,0.025,0.07,0.06,0.09,3,2.5,5];
// iris centre, the two eye corners (listed left to right in the camera image) and the two lids, for each eye
const EYES=[{iris:468,a:33,b:133,top:159,bot:145},{iris:473,a:362,b:263,top:386,bot:374}];
function featuresFrom(res,vw,vh){
  const L=res?.faceLandmarks?.[0]; if(!L||L.length<478) return null;
  const P=i=>[L[i].x*vw,L[i].y*vh];
  let u=0,v=0,open=0,lid=0;
  for(const e of EYES){
    const a=P(e.a), b=P(e.b), w=Math.hypot(b[0]-a[0],b[1]-a[1])||1, ex=[(b[0]-a[0])/w,(b[1]-a[1])/w], ey=[-ex[1],ex[0]], m=[(a[0]+b[0])/2,(a[1]+b[1])/2];
    const rel=(p,ax)=>((p[0]-m[0])*ax[0]+(p[1]-m[1])*ax[1])/w, i=P(e.iris), t=P(e.top), d=P(e.bot);
    u+=rel(i,ex)/2; v+=rel(i,ey)/2; lid+=rel(t,ey)/2; open+=Math.hypot(t[0]-d[0],t[1]-d[1])/w/2;
  }
  const B={}; for(const c of res.faceBlendshapes?.[0]?.categories||[]) B[c.categoryName]=c.score;
  const g=k=>B[k]||0;
  const across=((g('eyeLookOutLeft')-g('eyeLookInLeft'))+(g('eyeLookInRight')-g('eyeLookOutRight')))/2;
  const updown=(g('eyeLookUpLeft')+g('eyeLookUpRight')-g('eyeLookDownLeft')-g('eyeLookDownRight'))/2;
  // 4x4 head transform, column-major: rotation, then translation in centimetres
  const M=res.facialTransformationMatrixes?.[0]?.data; let yaw=0,pit=0,rol=0,tx=0,ty=0,tz=0;
  if(M){ const R=(r,c)=>M[c*4+r], n=Math.hypot(R(0,2),R(1,2),R(2,2))||1;
    yaw=Math.atan2(R(0,2),R(2,2)); pit=Math.asin(Math.max(-1,Math.min(1,-R(1,2)/n))); rol=Math.atan2(R(1,0),R(1,1)); tx=M[12]; ty=M[13]; tz=M[14]; }
  const nose=P(1), a=P(33), b=P(263);
  return {f:[u,v,across,updown,open,lid,yaw,pit,rol,tx,ty,tz],blink:(g('eyeBlinkLeft')+g('eyeBlinkRight'))/2,
    head:{x:nose[0]/vw,y:nose[1]/vw,s:Math.hypot(b[0]-a[0],b[1]-a[1])/vw}};
}

/* ---------- the gaze model ----------
   Targets are screen positions (0..1 of the whole screen, so moving or fullscreening the window keeps the calibration).
   One weighted ridge regression per axis, with an unpenalised intercept. Every dot carries the same total weight however
   many frames it produced. The ridge strength and whether to add curved terms are chosen by leaving one dot out at a time.
   Ridge and camera noise both squeeze predictions toward the middle, so a gain measured on the left-out dots stretches them back. */
function solveLin(A,b){ // Gaussian elimination with partial pivoting
  const n=b.length, M=A.map((r,i)=>[...r,b[i]]);
  for(let c=0;c<n;c++){ let p=c; for(let r=c+1;r<n;r++) if(Math.abs(M[r][c])>Math.abs(M[p][c])) p=r; if(p!==c){ const t=M[c]; M[c]=M[p]; M[p]=t; }
    const d=M[c][c]||1e-12; for(let r=c+1;r<n;r++){ const f=M[r][c]/d; if(f) for(let k=c;k<=n;k++) M[r][k]-=f*M[c][k]; } }
  const x=new Array(n).fill(0); for(let i=n-1;i>=0;i--){ let s=M[i][n]; for(let k=i+1;k<n;k++) s-=M[i][k]*x[k]; x[i]=s/(M[i][i]||1e-12); } return x;
}
function expand(z,set){ const x=[...z]; if(set==='curve'){ const [a,b,c,d]=z; x.push(c*c,d*d,c*d,a*b); } return x; }
// groups: [{t:[tx,ty], rows:[feature arrays], w: weight of the whole group, dot: true for a still-head dot}]
function scaler(groups){
  const d=FEAT.length, mu=new Array(d).fill(0), sd=new Array(d).fill(0); let W=0;
  for(const g of groups){ const w=g.w/g.rows.length; for(const r of g.rows){ W+=w; for(let j=0;j<d;j++) mu[j]+=w*r[j]; } }
  for(let j=0;j<d;j++) mu[j]/=W;
  for(const g of groups){ const w=g.w/g.rows.length; for(const r of g.rows) for(let j=0;j<d;j++) sd[j]+=w*(r[j]-mu[j])**2/W; }
  return {mu,sd:sd.map((v,j)=>Math.max(Math.sqrt(v),FLOOR[j]))};
}
const design=(f,sc,set)=>expand(f.map((v,j)=>Math.max(-5,Math.min(5,(v-sc.mu[j])/sc.sd[j]))),set);
// weighted sums for both axes; the ridge solve for any strength is then cheap
function moments(groups,sc,set){
  const X=[], T=[], Ws=[];
  for(const g of groups){ const w=g.w/g.rows.length; for(const r of g.rows){ X.push(design(r,sc,set)); T.push(g.t); Ws.push(w); } }
  const p=X[0].length, xm=new Array(p).fill(0), tm=[0,0]; let W=0;
  for(let i=0;i<X.length;i++){ W+=Ws[i]; for(let j=0;j<p;j++) xm[j]+=Ws[i]*X[i][j]; tm[0]+=Ws[i]*T[i][0]; tm[1]+=Ws[i]*T[i][1]; }
  for(let j=0;j<p;j++) xm[j]/=W; tm[0]/=W; tm[1]/=W;
  const A=Array.from({length:p},()=>new Array(p).fill(0)), bx=new Array(p).fill(0), by=new Array(p).fill(0), c=new Array(p);
  for(let i=0;i<X.length;i++){ for(let j=0;j<p;j++) c[j]=X[i][j]-xm[j];
    const ex=T[i][0]-tm[0], ey=T[i][1]-tm[1];
    for(let j=0;j<p;j++){ const wc=Ws[i]*c[j]; bx[j]+=wc*ex; by[j]+=wc*ey; const row=A[j]; for(let k=j;k<p;k++) row[k]+=wc*c[k]; } }
  for(let j=0;j<p;j++) for(let k=0;k<j;k++) A[j][k]=A[k][j];
  return {p,xm,tm,A,b:[bx,by]};
}
function solveAxis(mo,axis,lam){
  const A=mo.A.map((r,j)=>{ const q=[...r]; q[j]+=lam*(j>=FEAT.length?4:1); return q; }); // curved terms are held back harder
  const w=solveLin(A,[...mo.b[axis]]); let b0=mo.tm[axis]; for(let j=0;j<mo.p;j++) b0-=w[j]*mo.xm[j];
  return {w,b0};
}
const evalAxis=(m,x)=>{ let s=m.b0; for(let j=0;j<x.length;j++) s+=m.w[j]*x[j]; return s; };
const LAMS=[0.003,0.01,0.03,0.1,0.3,1,3];
function fitGaze(groups){
  const dots=groups.map((g,i)=>g.dot?i:-1).filter(i=>i>=0); if(dots.length<6) return null;
  const folds=dots.map(i=>{ const train=groups.filter((_,j)=>j!==i), sc=scaler(train); return {i,sc,mo:{lin:moments(train,sc,'lin'),curve:moments(train,sc,'curve')}}; });
  const axes=[0,1].map(axis=>{
    let best=null;
    for(const set of ['lin','curve']) for(const lam of LAMS){
      const pred=folds.map(F=>{ const m=solveAxis(F.mo[set],axis,lam); return median(groups[F.i].rows.map(r=>evalAxis(m,design(r,F.sc,set)))); });
      const tgt=folds.map(F=>groups[F.i].t[axis]), err=mean(pred.map((p,k)=>Math.abs(p-tgt[k]))), score=err*(set==='curve'?1.04:1); // curved only if clearly better
      if(!best||score<best.score) best={set,lam,err,score,pred,tgt};
    }
    // how much the left-out predictions are squeezed; leaving out an edge dot exaggerates it, so only part is applied
    const pm=mean(best.pred), tm=mean(best.tgt); let sxy=0,sxx=0; best.pred.forEach((p,k)=>{ sxy+=(p-pm)*(best.tgt[k]-tm); sxx+=(p-pm)**2; });
    best.gain=1+0.6*(Math.max(0.9,Math.min(1.6,sxx>1e-9?sxy/sxx:1))-1); best.centre=tm;
    return best;
  });
  const sc=scaler(groups), mo={lin:moments(groups,sc,'lin'),curve:moments(groups,sc,'curve')};
  return {v:2,sc,axes:axes.map((a,axis)=>({set:a.set,lam:a.lam,gain:a.gain,centre:a.centre,...solveAxis(mo[a.set],axis,a.lam)})),
    loo:[axes[0].err,axes[1].err],touch:[1,0,1,0]};
}
function predictGaze(m,f){
  const out=m.axes.map(a=>{ const p=evalAxis(a,design(f,m.sc,a.set)); return a.centre+(p-a.centre)*a.gain; });
  const t=m.touch||[1,0,1,0]; return [t[0]*out[0]+t[1],t[2]*out[1]+t[3]];
}
// drop frames where the iris jumped (a half blink, a bad detection)
function cleanRows(rows){
  if(rows.length<6) return rows;
  const med=[0,1,2,3].map(j=>median(rows.map(r=>r[j]))), mad=med.map((m,j)=>Math.max(median(rows.map(r=>Math.abs(r[j]-m))),FLOOR[j]*0.12));
  const keep=rows.filter(r=>med.every((m,j)=>Math.abs(r[j]-m)<=4*mad[j])); return keep.length>=Math.min(6,rows.length)?keep:rows;
}
const thin=(rows,n)=>rows.length<=n?rows:Array.from({length:n},(_,i)=>rows[Math.floor(i*rows.length/n)]);
const packGroups=gs=>gs.map(g=>({t:g.t.map(v=>+v.toFixed(4)),w:g.w,dot:g.dot?1:0,rows:thin(g.rows,g.dot?16:80).map(r=>r.map(v=>+v.toFixed(4)))}));
const validModel=m=>!!(m&&m.v===2&&m.sc&&Array.isArray(m.sc.mu)&&m.sc.mu.length===FEAT.length&&Array.isArray(m.axes)&&m.axes.length===2&&m.axes.every(a=>Array.isArray(a.w)&&Number.isFinite(a.b0)));

/* ---------- screen <-> window ---------- */
function viewOrigin(){ const full=!!document.fullscreenElement, bw=Math.max(0,Math.min(12,(outerWidth-innerWidth)/2));
  return {x:(window.screenX??window.screenLeft??0)+(full?0:bw),y:(window.screenY??window.screenTop??0)+(full?0:Math.max(0,Math.min(200,outerHeight-innerHeight-bw)))}; }
const scrW=()=>screen.width||innerWidth, scrH=()=>screen.height||innerHeight;
const toScreen=(cx,cy)=>{ const o=viewOrigin(); return [(o.x+cx)/scrW(),(o.y+cy)/scrH()]; };
const toClient=(u,v)=>{ const o=viewOrigin(); return [u*scrW()-o.x,v*scrH()-o.y]; };

/* ---------- the tracker: in a background worker ----------
   One detection takes about 15 ms. On the page's own thread that blocked Sky Race (120 fps fell to about 50), so the model runs in a
   worker: the page only hands it a camera frame and gets the handful of numbers back. If a worker can't be used, it runs on the page. */
const lmOptions=(url,delegate)=>({baseOptions:{modelAssetPath:url,delegate},runningMode:'VIDEO',numFaces:1,outputFaceBlendshapes:true,outputFacialTransformationMatrixes:true});
function workerMain(){
  let lm=null, cv=null, lastLight=-1e9, light=null;
  self.onmessage=async e=>{
    const m=e.data;
    if(m.type==='init'){
      try{
        const mod=await import(m.base+'/vision_bundle.mjs'), fs=await mod.FilesetResolver.forVisionTasks(m.base+'/wasm');
        const mk=d=>mod.FaceLandmarker.createFromOptions(fs,Object.assign(lmOptions(m.model,d),d==='GPU'?{canvas:new OffscreenCanvas(1,1)}:{}));
        let delegate='GPU'; try{ lm=await mk('GPU'); }catch(err){ delegate='CPU'; lm=await mk('CPU'); }
        self.postMessage({type:'ready',delegate});
      }catch(err){ self.postMessage({type:'fail',error:String(err&&err.message||err)}); }
      return;
    }
    const bm=m.bitmap, t0=performance.now(); let d=null, error=null;
    try{ d=featuresFrom(lm.detectForVideo(bm,m.t),bm.width,bm.height); }catch(err){ error=String(err&&err.message||err); }
    const ms=performance.now()-t0;
    if(m.t-lastLight>1000){ lastLight=m.t; try{ cv=cv||new OffscreenCanvas(32,24); const g=cv.getContext('2d',{willReadFrequently:true}); g.drawImage(bm,0,0,32,24); light=brightness(g.getImageData(0,0,32,24).data); }catch(err){} }
    bm.close(); self.postMessage({type:'result',d,ms,light,error});
  };
}
function brightness(px){ let l=0; for(let i=0;i<px.length;i+=4) l+=0.3*px[i]+0.59*px[i+1]+0.11*px[i+2]; return Math.round(l/(px.length/4)); }
function startWorker(){
  return new Promise((res,rej)=>{
    if(typeof Worker==='undefined'||typeof OffscreenCanvas==='undefined'||typeof createImageBitmap==='undefined') return rej(new Error('no worker support'));
    // the worker is built from the same functions the page uses, so there is one definition of the features
    const src=[`const EYES=${JSON.stringify(EYES)};`,`const lmOptions=${lmOptions.toString()};`,featuresFrom.toString(),brightness.toString(),`(${workerMain.toString()})();`].join('\n');
    const url=URL.createObjectURL(new Blob([src],{type:'text/javascript'})); let w;
    try{ w=new Worker(url); }catch(e){ return rej(e); }
    const give=e=>{ clearTimeout(timer); try{ w.terminate(); }catch{} URL.revokeObjectURL(url); rej(e); };
    const timer=setTimeout(()=>give(new Error('worker timed out')),45000);
    w.onerror=e=>give(new Error(e.message||'worker error'));
    w.onmessage=e=>{ const m=e.data; if(m.type==='fail') return give(new Error(m.error));
      if(m.type==='ready'){ clearTimeout(timer); URL.revokeObjectURL(url); S.delegate=m.delegate; w.onmessage=onWorkerResult; w.onerror=()=>{ if(S.worker===w) workerDied(); }; res(w); } };
    w.postMessage({type:'init',base:BASE,model:MODEL_URL});
  });
}
function onWorkerResult(e){
  const m=e.data; S.busy=false; if(!S.running) return;
  S.detMs=S.detMs?S.detMs*0.9+m.ms*0.1:m.ms; if(m.light!=null) S.light=m.light;
  if(m.error){ if(++S.errs>30) workerDied(); return; }
  S.errs=0; if(m.d) onFace(m.d,performance.now());
}
async function workerDied(){ // carry on on the page's own thread rather than stopping
  console.warn('eye worker failed; tracking on the page instead'); try{ S.worker?.terminate(); }catch{} S.worker=null; S.busy=false;
  try{ S.lm=await startOnPage(); }catch(e){ stop(); msg('The eye tracker stopped working. Press Start camera to try again.',true); }
}
async function startOnPage(){
  const mod=await import(BASE+'/vision_bundle.mjs'), fs=await mod.FilesetResolver.forVisionTasks(BASE+'/wasm');
  try{ const l=await mod.FaceLandmarker.createFromOptions(fs,lmOptions(MODEL_URL,'GPU')); S.delegate='GPU'; return l; }
  catch{ const l=await mod.FaceLandmarker.createFromOptions(fs,lmOptions(MODEL_URL,'CPU')); S.delegate='CPU'; return l; }
}
function closeTracker(){ try{ S.worker?.terminate(); }catch{} S.worker=null; try{ S.lm?.close(); }catch{} S.lm=null; S.busy=false; }

/* ---------- camera and tracking ---------- */
async function start(){
  if(S.running||S.loading) return;
  S.loading=true; $('eyStart').disabled=true; msg('Loading the eye tracker. The first time takes a little while.');
  const fail=t=>{ S.loading=false; $('eyStart').disabled=false; stopCamera(); closeTracker(); msg(t,true); };
  try{
    S.worker=null; S.lm=null;
    if(!S.forceMain){ try{ S.worker=await startWorker(); }catch(e){ console.warn('eye worker unavailable:',e.message); } }
    if(!S.worker) S.lm=await startOnPage();
  }catch(e){ console.warn(e); return fail('Could not load the eye tracker. Check your internet connection.'); }
  try{
    // more pixels on the eyes means a steadier iris, so ask for 720p
    S.stream=await navigator.mediaDevices.getUserMedia({video:{width:{ideal:1280},height:{ideal:720},frameRate:{ideal:30},facingMode:'user'},audio:false});
    const v=document.createElement('video'); v.id='eyVideo'; v.muted=true; v.playsInline=true; v.srcObject=S.stream; document.body.appendChild(v); S.video=v; await v.play();
  }catch(e){ return fail(`The camera didn't start (${e?.message||e}). Allow camera access for this page and try again.`); }
  S.loading=false; S.running=true; S.vt=-1; S.busy=false; S.errs=0; S.sent=0; S.fresh=true; S.disp=null; S.lastFace=performance.now(); S.lost=false; resetFilter(); showPreview(); adoptFs(); watchFrames(S.video);
  $('eyStop').disabled=false; $('eyCalib').disabled=false; $('eyTouch').disabled=!S.model; $('eyTest').disabled=false;
  loop();
  msg(S.model?'Tracking with your saved calibration. If the cursor is a little off, use “Quick touch-up”.':'Tracking. Press “Calibrate” and follow the dots: there is nothing to click.');
}
function stopCamera(){ try{ S.stream?.getTracks().forEach(t=>t.stop()); }catch{} S.stream=null; S.video?.remove(); S.video=null; }
function stop(){
  cancelAnimationFrame(S.raf); S.running=false; S.sm=null; S.disp=null; S.raw=null; S.fly=null; S.feat=null; setHover(null); endCalib(); stopCamera(); closeTracker();
  $('eyStart').disabled=false; $('eyStop').disabled=true; $('eyCalib').disabled=true; $('eyTouch').disabled=true;
  msg('Eye tracking stopped and the camera is off.');
}
function showPreview(){ S.video?.classList.toggle('off',!$('eyPreview').checked||!!S.calib); }
// remember when the camera delivers a new picture, so the same one is never analysed twice
function watchFrames(v){ if(!v.requestVideoFrameCallback) return; const f=()=>{ if(S.video!==v) return; S.fresh=true; S.rvfc=performance.now(); v.requestVideoFrameCallback(f); }; v.requestVideoFrameCallback(f); }
const MIN_GAP=30; // ms: about 30 analyses a second, which is all a webcam delivers
function loop(){
  if(!S.running) return; S.raf=requestAnimationFrame(loop);
  const v=S.video, now=performance.now(); if(!v||v.readyState<2||S.busy||now-S.sent<MIN_GAP||(!S.worker&&!S.lm)) return;
  if(!S.fresh){ if(S.rvfc&&now-S.rvfc<250) return; if(v.currentTime===S.vt) return; } // the second test is for browsers that don't report new frames
  S.fresh=false; S.vt=v.currentTime; S.sent=now;
  if(S.worker){
    const w=S.worker; S.busy=true; // one frame in flight at a time: a slow machine drops frames instead of falling behind
    createImageBitmap(v).then(bitmap=>{ if(S.worker!==w){ bitmap.close(); return; } w.postMessage({type:'frame',bitmap,t:now},[bitmap]); }).catch(()=>{ S.busy=false; });
    return;
  }
  let res=null; try{ res=S.lm.detectForVideo(v,now); }catch(e){ if(!S.detErr){ S.detErr=true; console.warn(e); } return; }
  const d=featuresFrom(res,v.videoWidth,v.videoHeight); if(d) onFace(d,now);
}
function onFace(d,now){
  S.frames++; S.lastFace=now; S.feat=d.f;
  if(S.lost){ S.lost=false; if(!S.calib) msg('Face found again.'); }
  if(S.prevHead){ const dt=Math.max(0.016,(now-S.prevHead.t)/1000); S.headSpd=0.7*S.headSpd+0.3*Math.hypot(d.head.x-S.prevHead.x,d.head.y-S.prevHead.y)/dt; }
  S.prevHead={x:d.head.x,y:d.head.y,t:now}; S.head=d.head;
  // a blink is judged against your own open-eye level, because looking down also narrows the eyes
  let blink=d.blink>Math.max(0.45,S.blinkBase+0.3);
  if(!blink) S.blinkBase+=0.02*(d.blink-S.blinkBase);
  if(blink){ if(!S.blinkT0) S.blinkT0=now; else if(now-S.blinkT0>400) blink=false; } else S.blinkT0=0; // "closed" this long is not a blink
  S.blink=blink; if(blink){ S.blinkAt=now; return; }
  if(now-S.blinkAt<90) return; // the lid is still moving: keep the last good gaze
  if(S.calib){ calibFrame(d,now); return; }
  if(!S.model){ S.sm=null; return; }
  const [u,v]=predictGaze(S.model,d.f), [px,py]=toClient(u,v);
  smooth(px-S.bias.x,py-S.bias.y,now);
}
/* Flying needs a quicker signal than a cursor does: a steady cursor matters for clicking, but a bird should answer at once.
   This one skips the 3-frame median and filters less. A single wild frame is still held back until a second one agrees. */
function steerFilter(x,y,now){
  const f=S.fly||(S.fly={x:new OneEuro(),y:new OneEuro(),last:null,wild:null,out:null});
  const big=Math.max(220,(S.acc||90)*2.2);
  if(f.last&&Math.hypot(x-f.last.x,y-f.last.y)>big){
    if(!f.wild||Math.hypot(x-f.wild.x,y-f.wild.y)>big*0.7){ f.wild={x,y}; return; }
    f.x.reset(); f.y.reset();
  }
  f.wild=null; f.last={x,y};
  const sv=Math.max(1,Math.min(20,+$('eySmooth').value||4)), minC=7.2/sv; // still follows the Smoothing setting
  f.out={x:f.x.step(x,now,minC,0.012),y:f.y.step(y,now,minC,0.012),t:now};
}
function smooth(x,y,now){
  S.raw={x,y};
  steerFilter(x,y,now);
  const place=(ax,ay)=>{
    const sv=Math.max(1,Math.min(20,+$('eySmooth').value||4)), minC=3.6/sv;
    S.sm={x:Math.max(0,Math.min(innerWidth,S.fx.step(ax,now,minC,0.004))),y:Math.max(0,Math.min(innerHeight,S.fy.step(ay,now,minC,0.004)))};
    S.hist.push({x:ax,y:ay,t:now}); while(S.hist.length&&now-S.hist[0].t>900) S.hist.shift();
  };
  // a real jump of the eyes (two frames in a row far from the cursor and close to each other) moves the cursor there at once
  const big=Math.max(170,(S.acc||90)*1.8);
  if(S.sm&&Math.hypot(x-S.sm.x,y-S.sm.y)>big){
    const j=S.jump; S.jump={x,y};
    if(j&&Math.hypot(x-j.x,y-j.y)<big*0.7){ resetFilter(); const ax=(x+j.x)/2, ay=(y+j.y)/2; S.med=[{x:ax,y:ay}]; place(ax,ay); return; }
  } else S.jump=null;
  // median of the last 3 frames removes single-frame spikes
  S.med.push({x,y}); while(S.med.length>3) S.med.shift();
  place(median(S.med.map(p=>p.x)),median(S.med.map(p=>p.y)));
}

/* ---------- calibration memory ----------
   Every finished calibration is written to a log (accuracy, light, face size, frame rate), kept in the browser and in "Back up all training".
   Each person can also keep a named profile (their own model and the samples it was fitted from), restored in one click. */
const LOGKEY='emgPosture.eyeCalLog', PROFKEY='emgPosture.eyeProfiles', CURKEY='emgPosture.eyeProfile', MAXLOG=80, MAXPROF=6;
const lsGet=(k,d)=>{ try{ const v=JSON.parse(localStorage.getItem(k)||'null'); return v??d; }catch{ return d; } };
const lsSet=k=>v=>{ try{ localStorage.setItem(k,typeof v==='string'?v:JSON.stringify(v)); return true; }catch{ return false; } };
const getLog=()=>{ const l=lsGet(LOGKEY,[]); return Array.isArray(l)?l:[]; };
const curProfile=()=>localStorage.getItem(CURKEY)||'';
const snapshot=()=>({t:Date.now(),model:S.model,groups:S.groups,acc:S.acc,bias:S.bias});
function adopt(m){
  if(!m||!validModel(m.model)) return false;
  S.model=m.model; S.groups=Array.isArray(m.groups)?m.groups:null; S.acc=Number.isFinite(m.acc)?m.acc:null; S.bias=m.bias&&Number.isFinite(m.bias.x)?m.bias:{x:0,y:0};
  resetFilter(); S.sm=null; $('eyTouch').disabled=!S.running; return true;
}
function forget(){ S.model=null; S.groups=null; S.acc=null; S.bias={x:0,y:0}; S.sm=null; resetFilter(); $('eyTouch').disabled=true; }
function saveModel(){ lsSet(MODELKEY)(snapshot()); }
function saveModelSoon(){ clearTimeout(S.saveT); S.saveT=setTimeout(saveModel,1500); }
function logCalibration(rec){
  const l=getLog(); l.push({t:Date.now(),eng:'mp',who:curProfile(),w:innerWidth,h:innerHeight,smooth:+$('eySmooth').value||4,...S.cond,...rec});
  while(l.length>MAXLOG) l.shift(); lsSet(LOGKEY)(l); renderHist();
}
function renderHist(){
  const el=$('eyHist'); if(!el) return; const l=getLog().filter(r=>r.ok&&r.eng==='mp');
  if(!l.length){ el.textContent='No calibrations recorded yet with this tracker. Each one you finish is saved here.'; return; }
  const last=l.slice(-5).reverse().map(r=>`${new Date(r.t).toLocaleDateString(undefined,{month:'short',day:'numeric'})} ${r.who||'default'}: ${r.pct.toFixed(1)}%`).join(' · ');
  let t=`${l.length} calibration${l.length>1?'s':''} recorded. Typical error ${median(l.slice(-6).map(r=>r.pct)).toFixed(1)}% of window width. Latest: ${last}.`;
  const best=l.filter(r=>r.pct<7&&r.light!=null&&r.fw!=null);
  if(best.length>=2) t+=` Your best runs had face brightness about ${Math.round(median(best.map(r=>r.light)))}/255 and face width about ${Math.round(100*median(best.map(r=>r.fw)))}% of the camera view.`;
  el.textContent=t;
}
function logCsv(){
  const cols=['t','eng','who','w','h','kind','acc','pct','accX','accY','reachX','reachY','rej','light','fw','fps','smooth','head','ok'];
  const rows=getLog().map(r=>cols.map(c=>{ const v=r[c]; return c==='t'?new Date(v).toISOString():v==null?'':String(v).replace(/[",\n]/g,' '); }).join(','));
  const a=document.createElement('a'); a.href=URL.createObjectURL(new Blob([cols.join(',')+'\n'+rows.join('\n')],{type:'text/csv'})); a.download='eye-calibration-log.csv'; a.click(); setTimeout(()=>URL.revokeObjectURL(a.href),2000);
}
function profiles(){ const p=lsGet(PROFKEY,{}); return p&&typeof p==='object'&&!Array.isArray(p)?p:{}; }
function saveProfile(name,quiet){
  name=(name||curProfile()||'').trim(); if(!name||!S.model) return false;
  const P=profiles(); for(const n of Object.keys(P)) if(!validModel(P[n].model)) delete P[n]; // profiles from the old tracker can't be used any more
  P[name]=snapshot();
  for(const n of Object.keys(P).sort((a,b)=>P[b].t-P[a].t).slice(MAXPROF)) if(n!==name) delete P[n];
  let ok=lsSet(PROFKEY)(P);
  for(const n of Object.keys(P).sort((x,y)=>P[x].t-P[y].t)){ if(ok) break; if(n===name) continue; delete P[n]; ok=lsSet(PROFKEY)(P); }
  if(!ok){ if(!quiet) msg('The browser has no room to save this profile. Delete an old one first.',true); return false; }
  localStorage.setItem(CURKEY,name); renderProfiles(); return true;
}
function applyProfile(name){ const p=profiles()[name]; if(!p||!adopt(p)) return false; localStorage.setItem(CURKEY,name); saveModel(); return true; }
function newPerson(name){
  name=(name||'').trim(); if(!name) return;
  forget(); try{ localStorage.removeItem(MODELKEY); }catch{} localStorage.setItem(CURKEY,name); renderProfiles();
  msg(`Profile "${name}" is new. Calibrate now.`);
}
function renderProfiles(){
  const sel=$('eyProf'); if(!sel) return; const P=profiles(), cur=curProfile(), names=Object.keys(P).filter(n=>validModel(P[n].model)).sort((a,b)=>P[b].t-P[a].t);
  sel.replaceChildren(); const o0=document.createElement('option'); o0.value=''; o0.textContent=names.length?'Choose a saved person…':'No saved people yet'; sel.append(o0);
  for(const n of names){ const o=document.createElement('option'); o.value=n; o.textContent=`${n} (${P[n].acc!=null?Math.round(P[n].acc)+' px':'new'}, ${new Date(P[n].t).toLocaleDateString()})`; if(n===cur) o.selected=true; sel.append(o); }
  $('eyWho').textContent=cur?`Calibrating as: ${cur}`:'No person selected: calibration is saved as "default".';
}

/* ---------- calibration ----------
   Hands-free: each dot waits for the eyes to arrive, records good frames, and moves on. Then (optionally) you keep looking at the
   middle dot while moving your head, which is what lets you move freely afterwards. Five new dots then measure the accuracy. */
function calibrate(kind){
  kind=kind==='touch'?'touch':'full';
  if(!S.running){ msg('Start eye tracking first.',true); return; }
  if(kind==='touch'&&!S.model){ msg('Do a full calibration first.',true); return; }
  if(S.calib) endCalib();
  const now=performance.now();
  S.calib={kind,phase:'ready',i:0,t0:now,dotT0:now,okSince:0,rows:[],groups:[],checks:[],touch:[],retry:0,skipped:0,head:$('eyHead')?.checked!==false};
  S.rej=0; S.sm=null; $('eyCalibLayer').hidden=false; showPreview(); renderCalib(); calibTick(S.calib);
}
const calibPoint=c=>c.phase==='dots'?CAL_PTS[c.i]:c.phase==='check'?CHECK_PTS[c.i]:c.phase==='touch'?TOUCH_PTS[c.i]:pct(50,50);
const calibCount=c=>c.phase==='dots'?CAL_PTS.length:c.phase==='check'?CHECK_PTS.length:TOUCH_PTS.length;
function calibFrame(d,now){
  const c=S.calib; if(!c||c.phase==='ready'||now-c.dotT0<(c.phase==='head'?1800:SETTLE)) return;
  if(c.phase!=='head'&&S.headSpd>0.6){ S.rej++; return; } // blurred frames while the head swings
  c.rows.push(d.f);
}
function calibTick(c){
  if(S.calib!==c) return; const now=performance.now(), el=now-c.dotT0;
  if(c.phase==='ready'){
    const ok=!S.lost&&S.feat&&now-S.lastFace<400&&S.quality.score>=30&&!S.blink;
    if(ok){ if(!c.okSince) c.okSince=now; } else c.okSince=0;
    if(el>2200&&c.okSince&&now-c.okSince>600) nextPhase(c,c.kind==='touch'?'touch':'dots',0);
    else if(el>3500) $('eyCalibText').textContent=`${S.lost||!S.feat?"I can't see your face yet.":S.quality.tips[0]||'Hold still for a moment.'} · Esc cancels`;
  } else if(c.phase==='head'){
    setRing(c,el/HEAD_MS);
    if(el>=HEAD_MS){ if(c.rows.length>=30) c.groups.push({t:toScreen(innerWidth/2,innerHeight/2),rows:c.rows,w:3,dot:false}); finishFit(c); }
  } else {
    setRing(c,Math.min(c.rows.length/WANT,1));
    if(c.rows.length>=WANT||(el>=DOT_MAX&&c.rows.length>=MIN_GOOD)) dotDone(c);
    else if(el>=DOT_MAX+1500){ // could not get enough clear frames
      if(c.retry<1){ c.retry++; c.rows=[]; c.dotT0=now; $('eyCalibText').style.opacity=1; $('eyCalibText').textContent="I couldn't see your eyes clearly. Keep looking at the dot and face the camera. · Esc cancels"; }
      else if(++c.skipped>3){ endCalib(); msg("Calibration stopped: the camera could not see your eyes well enough. Add light in front of your face, then try again.",true); }
      else dotDone(c,true);
    }
  }
  if(S.calib===c) c.timer=setTimeout(()=>calibTick(c),40);
}
function nextPhase(c,phase,i){ c.phase=phase; c.i=i||0; c.rows=[]; c.retry=0; c.dotT0=performance.now(); renderCalib(); }
function dotDone(c,skip){
  if(!skip){ const p=calibPoint(c), t=toScreen(p.x*innerWidth,p.y*innerHeight), rows=cleanRows(c.rows);
    if(c.phase==='dots') c.groups.push({t,rows,w:1,dot:true});
    else if(c.phase==='check') c.checks.push({t,rows,w:1,dot:true});
    else c.touch.push({t,p:[0,1].map(a=>median(rows.map(r=>predictGaze({...S.model,touch:null},r)[a])))}); }
  if(c.i+1<calibCount(c)){ nextPhase(c,c.phase,c.i+1); return; }
  if(c.phase==='dots'){ if(c.head) nextPhase(c,'head',0); else finishFit(c); }
  else if(c.phase==='check') finishCheck(c); else finishTouch(c);
}
function finishFit(c){
  const m=fitGaze(c.groups);
  if(!m){ endCalib(); msg('Calibration did not get enough good dots. Try again with more light on your face.',true); return; }
  c.model=m; nextPhase(c,'check',0);
}
const pxErr=(p,t)=>Math.hypot((p[0]-t[0])*scrW(),(p[1]-t[1])*scrH());
const predMedian=(m,rows)=>[0,1].map(a=>median(rows.map(r=>predictGaze(m,r)[a])));
// slope of predicted against true position over the dots: 1 = the cursor covers the same distance as your eyes
function reachOf(m,groups){ return [0,1].map(a=>{ const pred=groups.map(g=>predMedian(m,g.rows)[a]), tm=mean(groups.map(g=>g.t[a])), pm=mean(pred); let xy=0,xx=0;
  groups.forEach((g,k)=>{ xy+=(g.t[a]-tm)*(pred[k]-pm); xx+=(g.t[a]-tm)**2; }); return xx>0?xy/xx:0; }); }
function finishCheck(c){
  if(c.checks.length<3){ endCalib(); msg('Not enough clear frames on the check dots. Calibrate again.',true); return; }
  const meds=c.checks.map(g=>predMedian(c.model,g.rows));
  const acc=mean(meds.map((p,k)=>pxErr(p,c.checks[k].t)));
  const ax=mean(meds.map((p,k)=>Math.abs(p[0]-c.checks[k].t[0])*scrW())), ay=mean(meds.map((p,k)=>Math.abs(p[1]-c.checks[k].t[1])*scrH()));
  // measured on the check dots, which the model had not seen
  const reach=reachOf(c.model,c.checks);
  // A run where the cursor would hardly follow the eyes is rejected, so it can't replace a calibration that works.
  if(c.model.loo[0]>0.2||Math.min(...reach)<0.25){
    logCalibration({ok:0,kind:'full',acc:Math.round(acc),pct:+(acc/innerWidth*100).toFixed(2),reachX:+reach[0].toFixed(2),reachY:+reach[1].toFixed(2),rej:S.rej});
    endCalib(); resetFilter(); S.sm=null;
    $('eyAcc').textContent=`That run was not saved. Cursor travel compared with your eyes was only ${Math.round(reach[0]*100)}% across and ${Math.round(reach[1]*100)}% up-down.`;
    msg(`Calibration did not work: your eye movements barely changed what the camera measured.${S.model?' Your previous calibration is kept.':''} Sit closer, light your face from the front, put the camera at the top of the screen, then try again.`,true); return;
  }
  // the check dots have done their job, so the final model learns from them too
  const groups=[...c.groups,...c.checks], final=fitGaze(groups)||c.model;
  S.model=final; S.groups=packGroups(groups); S.acc=acc; S.bias={x:0,y:0}; resetFilter(); S.sm=null;
  const share=acc/innerWidth*100;
  logCalibration({ok:1,kind:'full',acc:Math.round(acc),pct:+share.toFixed(2),accX:Math.round(ax),accY:Math.round(ay),reachX:+reach[0].toFixed(2),reachY:+reach[1].toFixed(2),rej:S.rej,head:c.groups.some(g=>!g.dot)?1:0});
  endCalib(); saveModel(); saveProfile(curProfile()||'default',true); $('eyTouch').disabled=false;
  $('eyAcc').textContent=`Last calibration: average error ${Math.round(acc)} px (${share.toFixed(1)}% of the window width; sideways ${Math.round(ax)} px, up-down ${Math.round(ay)} px), measured on ${c.checks.length} dots the model had not seen. Cursor travel compared with your eyes: ${Math.round(reach[0]*100)}% across, ${Math.round(reach[1]*100)}% up-down (100% is ideal).`;
  if(Math.min(...reach)<0.6) msg(`Calibration saved, but the cursor will travel less than your eyes ${reach[0]<reach[1]?'sideways':'up and down'}. More light on your face and sitting a bit closer should fix it.`,true);
  else msg(share<6?'Calibration done. Very good accuracy.':share<11?'Calibration done. Good enough for buttons; “Quick touch-up” can tighten it.':'Calibration done, but accuracy is rough. More light on your face, no glare on glasses and sitting a bit closer help most.');
}
/* Quick touch-up: five dots that only re-aim and re-stretch the existing model (for when you have shifted in your chair). */
function fitTouch(pts){
  return [0,1].flatMap(a=>{ const p=pts.map(q=>q.p[a]), t=pts.map(q=>q.t[a]), pm=mean(p), tm=mean(t); let xy=0,xx=0; for(let i=0;i<p.length;i++){ xy+=(p[i]-pm)*(t[i]-tm); xx+=(p[i]-pm)**2; }
    const g=Math.max(0.75,Math.min(1.35,xx>1e-6?xy/xx:1)); return [g,tm-g*pm]; });
}
function finishTouch(c){
  if(c.touch.length<3){ endCalib(); msg('Not enough clear frames. Try the touch-up again.',true); return; }
  const T=fitTouch(c.touch); S.model={...S.model,touch:T}; S.bias={x:0,y:0}; resetFilter(); S.sm=null;
  const acc=mean(c.touch.map(q=>pxErr([T[0]*q.p[0]+T[1],T[2]*q.p[1]+T[3]],q.t)));
  S.acc=Math.max(acc,(S.acc||acc)*0.8); // measured on the dots it was just fitted to, so it is not allowed to look much better than before
  logCalibration({ok:1,kind:'touch',acc:Math.round(S.acc),pct:+(S.acc/innerWidth*100).toFixed(2),rej:S.rej});
  endCalib(); saveModel(); saveProfile(curProfile()||'default',true); msg('Touch-up done.');
}
function renderCalib(){
  const L=$('eyCalibLayer'), c=S.calib, T=$('eyCalibText'); for(const d of [...L.querySelectorAll('.cal-dot')]) d.remove();
  T.style.opacity=1; T.classList.remove('high');
  if(c.phase==='ready'){ T.textContent='Sit comfortably and look at the screen. A dot will appear: just look at it until it moves. There is nothing to click. · Esc cancels'; return; }
  const p=calibPoint(c), d=document.createElement('div'); d.className='cal-dot'; d.style.left=p.x*100+'%'; d.style.top=p.y*100+'%'; L.append(d); c.dotEl=d;
  T.classList.toggle('high',Math.abs(p.y-0.56)<0.1); // keep the text off a dot just below the middle
  const n=calibCount(c);
  T.textContent=c.phase==='head'?'Keep your eyes on the dot and slowly move your head: turn a little left and right, nod up and down, lean closer and back.'
    :c.phase==='check'?`Checking accuracy on new spots · ${c.i+1} of ${n}`:c.phase==='touch'?`Touch-up: look at the dot · ${c.i+1} of ${n} · Esc cancels`
    :c.i<2?`Look at the dot until it moves · ${c.i+1} of ${n} · Esc cancels`:`${c.i+1} of ${n}`;
  if(c.phase==='dots'&&c.i>=2) T.style.opacity=0.3; // so the text does not pull the eyes off the dot
  if(c.phase==='head') beepSoft();
}
function beepSoft(){ try{ S.ac??=new AudioContext(); const o=S.ac.createOscillator(), g=S.ac.createGain(); o.frequency.value=660; g.gain.setValueAtTime(0.1,S.ac.currentTime); g.gain.exponentialRampToValueAtTime(0.001,S.ac.currentTime+0.3); o.connect(g).connect(S.ac.destination); o.start(); o.stop(S.ac.currentTime+0.3); }catch{} }
function setRing(c,p){ c.dotEl?.style.setProperty('--p',Math.max(0,Math.min(1,p)).toFixed(2)); }
function endCalib(){ if(S.calib) clearTimeout(S.calib.timer); S.calib=null; $('eyCalibLayer').hidden=true; showPreview(); }
/* In fullscreen only the fullscreen element and its children are drawn, so the gaze region, the calibration screen and the camera preview move inside it. */
function adoptFs(){ const host=document.fullscreenElement||document.body;
  for(const id of ['eyCursor','eyCalibLayer','eyVideo']){ const n=document.getElementById(id); if(n&&n.parentNode!==host){ host.appendChild(n); if(id==='eyVideo') n.play?.().catch(()=>{}); } }
  if(S.test?.running&&S.test.target){ const A=$('eyArena'), b=S.test.target; b.style.left=Math.round(10+Math.random()*Math.max(0,A.clientWidth-90))+'px'; b.style.top=Math.round(10+Math.random()*Math.max(0,A.clientHeight-90))+'px'; } }
document.addEventListener('fullscreenchange',()=>{ if(S.calib){ endCalib(); msg('The window changed during calibration, so it was cancelled. Start it again.'); } adoptFs(); resetFilter(); S.sm=null; });

/* ---------- the gaze region ----------
   Eye trackers are never accurate to a pixel, so instead of one point the cursor is a region. Its radius grows with how much the gaze has been
   wandering over the last second and with the error measured at calibration, and shrinks when you fixate. Buttons are chosen by how much of the region they cover. */
const clampN=(v,a,b)=>Math.max(a,Math.min(b,v));
function regionTarget(){
  const h=S.hist; if(h.length<4) return S.r;
  let mx=0,my=0; for(const p of h){ mx+=p.x; my+=p.y; } mx/=h.length; my/=h.length;
  let v=0; for(const p of h) v+=(p.x-mx)**2+(p.y-my)**2; const sd=Math.sqrt(v/h.length);
  const acc=S.acc??90, k=+($('eyRegionScale')?.value||1);
  return clampN(1.3*Math.sqrt(sd*sd+(0.6*acc)**2+28*28)*k,44*Math.min(1,k),200*Math.max(1,k));
}
function pickRegion(x,y,r){
  const root=document.fullscreenElement||document, out=[], circ=Math.PI*r*r;
  for(const c of root.querySelectorAll(CLICKABLE)){
    if(c.disabled||c.closest('.calib-layer')||!shown(c)) continue;
    const b=c.getBoundingClientRect(); if(b.right<x-r||b.left>x+r||b.bottom<y-r||b.top>y+r) continue;
    const x0=Math.max(b.left,x-r), x1=Math.min(b.right,x+r), y0=Math.max(b.top,y-r), y1=Math.min(b.bottom,y+r); if(x1<=x0||y1<=y0) continue;
    const N=6; let hit=0; for(let i=0;i<N;i++) for(let j=0;j<N;j++){ const px=x0+(i+0.5)*(x1-x0)/N, py=y0+(j+0.5)*(y1-y0)/N; if((px-x)**2+(py-y)**2<=r*r) hit++; }
    const ov=hit/(N*N)*(x1-x0)*(y1-y0); if(ov<=0) continue;
    const cover=ov/Math.min(b.width*b.height,circ), cd=Math.hypot(b.left+b.width/2-x,b.top+b.height/2-y), near=1-Math.min(1,cd/(r+Math.max(b.width,b.height)/2)), inside=x>=b.left&&x<=b.right&&y>=b.top&&y<=b.bottom;
    out.push({el:c,cover,score:cover*0.6+near*0.35+(inside?0.25:0)+(c===S.lastBest?0.08:0)}); // the previous choice gets a small bonus so the highlight doesn't flicker
  }
  out.sort((a,b)=>b.score-a.score); return out.slice(0,8);
}
const regionOn=()=>!$('eyRegion')||$('eyRegion').checked;
function currentPick(){
  if(!S.sm) return null;
  if(regionOn()){ const l=pickRegion(S.sm.x,S.sm.y,S.r); S.cands=l; const b=l[0]&&l[0].score>=0.2?l[0].el:null; S.best=b; if(b) S.lastBest=b; return b; }
  S.cands=[]; S.best=pickTarget(S.sm.x,S.sm.y); return S.best;
}

/* ---------- picking what to click ---------- */
function shown(el){ if(el.offsetParent===null) return false; const r=el.getBoundingClientRect(); return r.width>0&&r.height>0; }
function pickTarget(x,y){
  let el=document.elementFromPoint(x,y); el=el?.closest?.(CLICKABLE)||null;
  if(el&&!el.disabled&&!el.closest('.calib-layer')) return el;
  if(!$('eySnap').checked) return null;
  let best=null, bd=Math.max(0,+$('eySnapR').value||90);
  for(const c of document.querySelectorAll(CLICKABLE)){
    if(c.disabled||c.closest('.calib-layer')||!shown(c)) continue;
    const r=c.getBoundingClientRect(), dx=Math.max(r.left-x,0,x-r.right), dy=Math.max(r.top-y,0,y-r.bottom), d=Math.hypot(dx,dy);
    if(d<bd){ bd=d; best=c; }
  }
  return best;
}
function setHover(el){ if(S.hover!==el){ S.hover?.classList.remove('gaze-hover'); S.hover?.style.removeProperty('--dwell'); S.hover=el; el?.classList.add('gaze-hover'); }
  const want=new Set(S.cands.filter(c=>c.cover>=0.06&&c.el!==el).map(c=>c.el)); for(const e of S.candEls) if(!want.has(e)) e.classList.remove('gaze-cand'); for(const e of want) e.classList.add('gaze-cand'); S.candEls=want; }
function scanTargets(now){
  let el=null; if(clicksAllowed()) el=currentPick(); else { S.cands=[]; S.best=null; }
  setHover(el);
  const ms=clampN(+($('eyDwellMs')?.value)||1000,400,3000), dwellOn=($('eyDwell')?.checked||S.forceDwell)&&clicksAllowed();
  if(!dwellOn||!el){ S.dwell={el:null,t0:now}; return; }
  if(S.dwell.el!==el){ S.dwell={el,t0:now}; el.style.removeProperty('--dwell'); return; }
  const p=Math.min(1,(now-S.dwell.t0)/ms); el.style.setProperty('--dwell',p.toFixed(2));
  if(p>=1&&now-S.lastDwellClick>700){ S.lastDwellClick=now; S.dwell={el:null,t0:now}; el.style.removeProperty('--dwell'); activate(el); }
}
const flying=()=>!!window.SkyRace?.eyeSteering?.(); // Sky Race steers with the gaze, so taps there don't click buttons
function clicksAllowed(){ return S.running&&!!S.sm&&$('eyClick').checked&&!S.calib&&EMG().activeTab()!=='tabGame'&&!flying(); }

function eyeClick(){ if(clicksAllowed()) activate(currentPick()); }
function activate(el){
  const cur=$('eyCursor'); cur.classList.add('flash'); setTimeout(()=>cur.classList.remove('flash'),150);
  const T=S.test;
  if(T?.running){
    if(el&&el===T.target){ const r=el.getBoundingClientRect(); T.errs.push(Math.hypot(S.sm.x-(r.left+r.width/2),S.sm.y-(r.top+r.height/2))); }
    else { T.miss++; showTest(); }
  }
  if(!el) return;
  driftFrom(el);
  if(el.tagName==='SELECT') el.focus(); else el.click();
}
// A confident click on a small target also nudges the offset, so slow drift corrects itself.
function driftFrom(el){
  if(!$('eyLearn')?.checked||!regionOn()||!S.sm||S.cands[0]?.el!==el||S.cands[0].cover<0.5) return; const r=el.getBoundingClientRect(); if(Math.max(r.width,r.height)>S.r*2) return;
  const ex=S.sm.x-(r.left+r.width/2), ey=S.sm.y-(r.top+r.height/2); if(Math.hypot(ex,ey)>S.r*0.8) return;
  S.bias={x:Math.max(-innerWidth*0.2,Math.min(innerWidth*0.2,S.bias.x+ex*0.15)),y:Math.max(-innerHeight*0.2,Math.min(innerHeight*0.2,S.bias.y+ey*0.15))}; saveModelSoon();
}

/* ---------- target practice ---------- */
function startTest(){
  if(!S.running){ msg('Start eye tracking first.',true); return; }
  S.test={running:true,n:10,i:0,miss:0,times:[],errs:[],target:null,t0:0};
  $('eyResults').innerHTML=''; nextTarget();
}
function nextTarget(){
  const T=S.test; if(T.i>=T.n){ finishTest(); return; }
  const A=$('eyArena'), size=70, w=A.clientWidth, h=A.clientHeight;
  const b=document.createElement('button'); b.type='button'; b.className='eye-target'; b.textContent=String(T.i+1);
  b.style.left=Math.round(10+Math.random()*Math.max(0,w-size-20))+'px'; b.style.top=Math.round(10+Math.random()*Math.max(0,h-size-20))+'px';
  b.onclick=()=>hitTarget(b);
  A.replaceChildren(b); T.target=b; T.t0=performance.now(); showTest();
}
function hitTarget(b){ const T=S.test; if(!T?.running||b!==T.target) return; T.times.push((performance.now()-T.t0)/1000); T.i++; nextTarget(); }
function showTest(){ const T=S.test; if(!T) return; const t=T.running?`Target ${Math.min(T.i+1,T.n)} of ${T.n} · misses ${T.miss}`:'Done'; $('eyTestInfo').textContent=t; $('eyArena').dataset.info=t; }
function finishTest(){
  const T=S.test; T.running=false; T.target=null;
  $('eyArena').innerHTML='<div class="small">Test finished. Start again to retry.</div>';
  const avgT=T.times.reduce((a,b)=>a+b,0)/Math.max(1,T.times.length), avgE=T.errs.length?T.errs.reduce((a,b)=>a+b,0)/T.errs.length:null;
  const acc=T.n/(T.n+T.miss)*100;
  $('eyResults').innerHTML=`<table><tr><th style="text-align:left">Result</th><th>Value</th></tr>
    <tr><td style="text-align:left">Targets hit</td><td>${T.n}</td></tr>
    <tr><td style="text-align:left">Missed taps (clicked nothing or the wrong thing)</td><td>${T.miss}</td></tr>
    <tr><td style="text-align:left">Click accuracy</td><td>${acc.toFixed(0)}%</td></tr>
    <tr><td style="text-align:left">Average time per target</td><td>${avgT.toFixed(2)} s</td></tr>
    <tr><td style="text-align:left">Average gaze distance from target centre at click</td><td>${avgE==null?'–':Math.round(avgE)+' px'}</td></tr></table>`;
  showTest();
}

/* ---------- tracking quality: brightness, face size and position, frame rate, jitter ---------- */
function qualityTick(){
  const tips=[]; let score=100, sd=null; const cond={}; const h=S.hist;
  if(h.length>=4){ let mx=0,my=0; for(const p of h){ mx+=p.x; my+=p.y; } mx/=h.length; my/=h.length; let v=0; for(const p of h) v+=(p.x-mx)**2+(p.y-my)**2; sd=Math.sqrt(v/h.length); }
  if(S.fps&&S.fps<12){ score-=30; tips.push('The tracker is running slowly: close other tabs.'); }
  if(sd!=null&&sd>130){ score-=15; tips.push('Gaze is jumpy: light your face evenly and avoid glare on glasses.'); }
  try{
    const v=S.video;
    if(v&&v.videoWidth){
      let l=S.worker?S.light:null;
      if(!S.worker){ const c=S.qc||(S.qc=document.createElement('canvas')); c.width=32; c.height=24; const g=c.getContext('2d',{willReadFrequently:true}); g.drawImage(v,0,0,32,24); l=brightness(g.getImageData(0,0,32,24).data); }
      if(l!=null){ cond.light=l; if(l<55){ score-=25; tips.push('Too dark: light your face from the front.'); } else if(l>205){ score-=15; tips.push('Too bright or backlit: avoid a window behind you.'); } }
      if(S.head&&!S.lost){ const fw=S.head.s*1.5, cx=S.head.x; cond.fw=+fw.toFixed(3); // the outer eye corners span about two thirds of the face width
        if(fw<0.17){ score-=15; tips.push('Move a little closer to the screen.'); } else if(fw>0.65){ score-=10; tips.push('Move back a little.'); }
        if(Math.abs(cx-0.5)>0.27){ score-=10; tips.push('Centre your face in the camera view.'); } } }
  }catch{}
  if(S.lost){ score=10; tips.unshift("Can't see your face."); }
  S.quality={score:Math.max(0,score),tips}; if(cond.light!=null||cond.fw!=null) S.cond={...S.cond,...cond}; S.cond.fps=S.fps;
}
/* ---------- loop + wiring ---------- */
function frame(now){
  requestAnimationFrame(frame);
  const cur=$('eyCursor'), on=S.running&&S.sm&&$('eyCursorOn').checked&&!S.calib&&!flying();
  cur.hidden=!on;
  if(S.running) S.r+=(regionTarget()-S.r)*0.12;
  const gdt=Math.min(0.1,(now-(S.glideT||now))/1000); S.glideT=now;
  if(!S.sm) S.disp=null; else if(!S.disp) S.disp={...S.sm}; else { const a=1-Math.exp(-gdt/0.04); S.disp.x+=(S.sm.x-S.disp.x)*a; S.disp.y+=(S.sm.y-S.disp.y)*a; }
  if(on){ const q=S.disp||S.sm; cur.style.transform=`translate(${Math.round(q.x-100)}px,${Math.round(q.y-100)}px) scale(${(regionOn()?S.r:18)/100})`; cur.classList.toggle('locked',!!S.best); }
  if(now-S.lastPick>70){ S.lastPick=now; scanTargets(now); } // scanning every button each frame made the page laggy
  if(S.running&&!S.lost&&S.lastFace&&now-S.lastFace>1500){ S.lost=true; setHover(null); if(!S.calib) msg("Can't see your face. Check the lighting and that nothing covers the camera.",true); }
  if(now-S.lastRead>1000){ S.fps=S.frames; S.frames=0; S.lastRead=now; }
  if(now-(S.qT||0)>1000){ S.qT=now; if(S.running) qualityTick(); }
  if(EMG().activeTab()==='tabEyes'){
    $('eyXY').textContent=S.sm?`${Math.round(S.sm.x)}, ${Math.round(S.sm.y)} · region ±${Math.round(S.r)} px`:'–';
    $('eyFps').textContent=S.running?String(S.fps):'–';
    const q=S.quality; $('eyQuality').textContent=S.running?`Tracking quality: ${q.score>=75?'good':q.score>=50?'fair':'poor'} (${q.score}%)${q.tips.length?' · '+q.tips.join(' '):''}`:'';
    $('eyErr').textContent=S.acc==null?'–':`${Math.round(S.acc)} px`;
    const ready=EMG().tapReady(); $('eyTapS').textContent=ready?'Ready':'Off';
    $('eyTap').textContent=ready?'Foot tap is ready.':'Foot tap is off. To click without it, turn on “Dwell to click” or the K key. To use your foot, train a model on the Foot tap tab and connect a signal.';
  }
}
function isTyping(e){ const t=e.target; return (t instanceof HTMLInputElement&&t.type!=='checkbox')||t instanceof HTMLSelectElement||t instanceof HTMLTextAreaElement; }
window.addEventListener('emgtap',eyeClick);
window.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&S.calib){ endCalib(); msg('Calibration cancelled.'); return; }
  if(e.key.toLowerCase()==='k'&&!e.repeat&&$('eyKey').checked&&!isTyping(e)) eyeClick();
});
window.addEventListener('pagehide',()=>{ if(S.model) saveModel(); });
function askName(q,d){ const n=prompt(q,d||''); return n&&n.trim()?n.trim().slice(0,40):''; }
$('eyProf').onchange=()=>{ const n=$('eyProf').value; if(!n) return; if(curProfile()&&curProfile()!==n) saveProfile(curProfile(),true); if(applyProfile(n)){ renderProfiles(); msg(`Loaded ${n}'s calibration.${S.running?' Use “Quick touch-up” if it is a little off.':' It is used when you start the camera.'}`); } };
$('eyProfNew').onclick=()=>{ const n=askName('Name for the new person (their own calibration is saved under it):'); if(!n) return; if(curProfile()) saveProfile(curProfile(),true); newPerson(n); };
$('eyProfSave').onclick=()=>{ if(!S.model){ msg('Calibrate first, then save.',true); return; } const n=curProfile()||askName('Save the current calibration as:','default'); if(n&&saveProfile(n)) msg(`Saved "${n}".`); };
$('eyProfDel').onclick=()=>{ const n=$('eyProf').value||curProfile(); const P=profiles(); if(!n||!P[n]) return; if(!confirm(`Delete the saved calibration for "${n}"? The calibration history log is kept.`)) return; delete P[n]; lsSet(PROFKEY)(P); if(curProfile()===n) localStorage.removeItem(CURKEY); renderProfiles(); msg(`Deleted "${n}".`); };
$('eyLogCsv').onclick=logCsv;
adopt(lsGet(MODELKEY,null));
renderProfiles(); renderHist();
$('eyStart').onclick=start;
$('eyStop').onclick=stop;
$('eyCalib').onclick=()=>calibrate('full');
$('eyTouch').onclick=()=>calibrate('touch');
$('eyTest').onclick=startTest;
$('eyClear').onclick=()=>{ forget(); try{ localStorage.removeItem(MODELKEY); }catch{} $('eyAcc').textContent=''; msg('Saved calibration cleared. Calibrate again before using eye clicks.'); };
$('eyPreview').onchange=showPreview;
requestAnimationFrame(frame);
window.EyeControl={_m:{featuresFrom,fitGaze,predictGaze,cleanRows,fitTouch,reachOf,FEAT},_state:()=>S,_feed:onFace,pickTarget,pickRegion,eyeClick,start,stop,calibrate,adoptFs,
  running:()=>S.running, calibrating:()=>!!S.calib,
  forceDwell:on=>{ S.forceDwell=!!on; }, // the in-game menu turns dwell selection on so it works without a foot tap
  recenter:(cx,cy)=>{ if(!S.sm) return false; S.bias={x:Math.max(-innerWidth*0.2,Math.min(innerWidth*0.2,S.bias.x+S.sm.x-cx)),y:Math.max(-innerHeight*0.2,Math.min(innerHeight*0.2,S.bias.y+S.sm.y-cy))}; resetFilter(); saveModelSoon(); return true; }, // "I'm looking at the middle right now"
  quality:()=>S.quality,
  gaze:()=>{ if(!S.running||!S.sm||S.calib) return null; const q=S.disp||S.sm; return {x:q.x,y:q.y,r:regionOn()?S.r:18}; },
  steerGaze:()=>{ const f=S.fly?.out; if(!S.running||!S.sm||!f||S.calib||S.lost) return null; return {x:f.x,y:f.y,r:regionOn()?S.r:18}; }}; // gaze is used by Sky Race steering
})();
