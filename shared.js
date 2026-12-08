/* Shared model: readings from real sensors (recordings and guided tests) are pooled, and visitors without their own
   model get one trained on the pool. Storage is one retained MQTT message per browser and kind on a public broker, so
   it is public, anyone can write to it, and the broker may drop it.
   HiveMQ's broker is used because broker.emqx.io did not keep retained messages when tested. Nothing is uploaded before the visitor says yes.
   Only window features are sent (no name, no raw signal), and never anything from the demo signal. */
const SHARE=(()=>{
  const ROOT=window.EMG_SHARE_ROOT||'emgposture-shared/v1', LS='emgPosture.share';
  const KINDS={posture:['standing','lying','walking'],tap:['tapping','still']}, NF=17;
  const CAP=100;       // windows kept per label for each contributor
  const MIN=50;        // windows per label the pool needs before it makes a model
  const MAXPOOL=600;   // windows per label used for training
  let S={consent:null,id:null,mine:{}};
  try{ Object.assign(S,JSON.parse(localStorage.getItem(LS)||'{}')); }catch{}
  S.id=S.id||randCode(16);
  const save=()=>{ try{ localStorage.setItem(LS,JSON.stringify(S)); }catch{} };
  const dirty=new Set(); let timer=null;

  /* ---- ui ---- */
  const box=document.createElement('div');
  box.style.cssText='position:fixed;left:12px;bottom:12px;z-index:9999;max-width:340px;background:#fff;color:#1d2a22;border:1px solid #cdc8b4;border-radius:12px;padding:10px 12px;font-size:13px;box-shadow:0 8px 24px -10px rgba(0,0,0,.35)';
  box.hidden=true; document.body.append(box);
  function button(text,fn){ const b=document.createElement('button'); b.type='button'; b.textContent=text; b.onclick=fn; b.style.marginRight='6px'; return b; }
  function ask(){
    box.textContent='';
    const p=document.createElement('div'); p.style.marginBottom='8px';
    p.textContent='Add your readings to the shared model? Features from your recordings and tests are then uploaded automatically. No name or raw signal is sent, but the upload is on a public server where anyone can read it.';
    box.append(p,button('Yes, share',()=>setConsent(true)),button('No',()=>setConsent(false))); box.hidden=false;
  }
  const toggle=document.createElement('label'); toggle.innerHTML='Share my readings with the shared model <input type="checkbox" id="shareOn">';
  $('predOn').closest('label').after(toggle);
  $('shareOn').checked=S.consent===true;
  $('shareOn').onchange=e=>setConsent(e.target.checked);

  function setConsent(yes){
    S.consent=yes; box.hidden=true; $('shareOn').checked=yes; save();
    if(yes){ for(const k of Object.keys(S.mine)) dirty.add(k); schedule(); }
    else { clearTimeout(timer); const kinds=Object.keys(S.mine); S.mine={}; dirty.clear(); save(); if(kinds.length) send(kinds.map(k=>[k,''])); } // empty retained message deletes the upload
  }

  /* ---- collect and upload ---- */
  function add(kind,label,f){
    if(demoTimer||!(port||wifiLink)||S.consent===false) return;
    const i=KINDS[kind].indexOf(label); if(i<0||!f||f.length!==NF||!f.every(Number.isFinite)) return;
    const key=cfgKey(); let m=S.mine[kind];
    if(!m||m.key!==key) m=S.mine[kind]={key,rows:[]};
    m.rows.push([i,...f.map(v=>+v.toPrecision(5))]);
    if(m.rows.filter(r=>r[0]===i).length>CAP) m.rows.splice(m.rows.findIndex(r=>r[0]===i),1);
    dirty.add(kind); schedule();
    if(S.consent===null&&box.hidden) ask();
  }
  function schedule(){ clearTimeout(timer); timer=setTimeout(flush,5000); } // after the take or test goes quiet
  function flush(){
    save(); if(S.consent!==true||!dirty.size) return;
    const list=[...dirty].filter(k=>S.mine[k]).map(k=>[k,JSON.stringify({v:1,key:S.mine[k].key,rows:S.mine[k].rows})]);
    dirty.clear(); send(list).catch(()=>{ for(const [k] of list) dirty.add(k); timer=setTimeout(flush,30000); });
  }
  async function connect(){
    await loadMqtt();
    return new Promise((res,rej)=>{
      const c=mqtt.connect('wss://broker.hivemq.com:8884/mqtt',{clientId:`emgs_${randCode(10)}`,clean:true,connectTimeout:8000,reconnectPeriod:0});
      c.on('connect',()=>res(c)); c.on('error',e=>{ c.end(true); rej(e); }); c.on('close',()=>rej(new Error('closed')));
    });
  }
  async function send(list){
    const c=await connect();
    try{ for(const [kind,text] of list) await new Promise((res,rej)=>c.publish(`${ROOT}/${S.id}/${kind}`,text,{qos:1,retain:true},e=>e?rej(e):res())); }
    finally{ c.end(); }
  }

  /* ---- download the pool and train ---- */
  async function download(){
    const c=await connect(), got={posture:[],tap:[]};
    c.on('message',(topic,buf)=>{
      const kind=topic.split('/').pop(); if(!got[kind]||got[kind].length>=200||buf.length>200000) return;
      let m; try{ m=JSON.parse(buf.toString()); }catch{ return; }
      if(m?.v!==1||m.key!==cfgKey()||!Array.isArray(m.rows)) return;
      const n={}, items=[];
      for(const r of m.rows){
        if(!Array.isArray(r)||r.length!==NF+1||!r.every(Number.isFinite)||!KINDS[kind][r[0]]) continue;
        if((n[r[0]]=(n[r[0]]||0)+1)<=CAP) items.push({label:KINDS[kind][r[0]],f:r.slice(1)});
      }
      if(items.length) got[kind].push(items);
    });
    c.subscribe(`${ROOT}/+/+`);
    await new Promise(r=>setTimeout(r,4000)); c.end();
    return got;
  }
  // Train, drop contributors the pooled model gets badly wrong (bad electrodes or junk), train again.
  function pooled(people,labels,required,fitter,guess){
    const build=list=>{
      const all=list.flat(), by=labels.map(l=>all.filter(d=>d.label===l));
      const classes=labels.filter((l,i)=>by[i].length>=MIN);
      if(!required.every(l=>classes.includes(l))) return null;
      const items=classes.flatMap(l=>{ const a=by[labels.indexOf(l)], step=Math.max(1,a.length/MAXPOOL), o=[]; for(let i=0;i<a.length;i+=step) o.push(a[Math.floor(i)]); return o; });
      const m=fitter(items,classes);
      const score=a=>{ const u=a.filter(d=>classes.includes(d.label)); return u.length?u.filter(d=>guess(m,d.f)===d.label).length/u.length:0; };
      return {m,items,classes,score,acc:score(items)};
    };
    let r=build(people); if(!r) return null;
    const keep=people.filter(p=>r.score(p)>=0.6);
    if(keep.length<people.length) r=build(keep);
    return r&&r.acc>=0.7?Object.assign(r,{people:keep.length}):null;
  }
  async function useShared(){
    const wantP=!model||model.builtin, wantT=!TAP.model||TAP.model.builtin||TAP.model.demo;
    if(!wantP&&!wantT) return;
    const got=await download(), key=cfgKey();
    const info=r=>`Shared model from ${r.people} contributor${r.people===1?'':'s'}, ${r.items.length} windows. Training your own will fit you better.`;
    if(wantP&&(!model||model.builtin)){
      const r=pooled(got.posture,KINDS.posture,['standing','lying'],
        (items,classes)=>Object.assign(fitSoftmax(items.map(d=>({label:d.label,f:d.f})),classes),{ctx:true}),
        (m,f)=>bestOf(postureML(m,f.slice(0,14),f.slice(14))));
      if(r&&cfgKey()===key){
        model=Object.assign(r.m,{type:'emg-posture-logreg',version:3,trained:new Date().toISOString(),cfg:{...cfg},builtin:true,shared:true,heldOutAcc:null,
          counts:Object.fromEntries(r.classes.map(k=>[k,r.items.filter(d=>d.label===k).length])),
          fftRule:fitPostureRule(r.items.map(d=>({label:d.label,f:d.f.slice(0,14)})),'auto',r.classes)});
        pHist=[]; fHist=[]; $('predOn').checked=true; showModelInfo(); $('trainMsg').textContent=info(r);
      }
    }
    if(wantT&&(!TAP.model||TAP.model.builtin||TAP.model.demo)){
      const r=pooled(got.tap,KINDS.tap,KINDS.tap,items=>fitLR(items,'tapping'),(m,f)=>predict(m,f)>=0.5?'tapping':'still');
      if(r&&cfgKey()===key){
        TAP.model=Object.assign(r.m,{type:'emg-tap-logreg',version:1,trained:new Date().toISOString(),cfg:{...cfg},key,builtin:true,shared:true,
          heldOutAcc:null,fftHeldOutAcc:null,fftRule:fitFFTRule(r.items,'auto','tapping')});
        TAP.pHist=[]; TAP.fHist=[]; tapShowInfo(); $('kTrainMsg').textContent=info(r);
      }
    }
  }
  addEventListener('load',()=>{ useShared().catch(e=>console.warn('Shared model not loaded:',e.message)); });
  return {add,flush,useShared,setConsent};
})();
