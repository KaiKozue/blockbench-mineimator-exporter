const {chromium}=require('playwright');const http=require('http'),fs=require('fs'),path=require('path'),os=require('os');
const root=process.env.BLOCKBENCH_DIR||path.join(__dirname,'../blockbench'),PLUG=path.join(__dirname,'../mineimator_exporter.js');
const mt={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png'};
const srv=http.createServer((q,r)=>{let f=path.join(root,decodeURIComponent(q.url.split('?')[0]));if(f.endsWith('/'))f+='index.html';fs.readFile(f,(e,d)=>{if(e){r.writeHead(404);return r.end()}r.writeHead(200,{'content-type':mt[path.extname(f)]||'application/octet-stream'});r.end(d)})}).listen(8942);
const URLP='https://raw.githubusercontent.com/KaiKozue/blockbench-mineimator-exporter/main/mineimator_exporter.js';
const check=(n,v)=>{console.log((v?'PASS ':'FAIL ')+n);if(!v)process.exitCode=1};
(async()=>{const b=await chromium.launch({args:['--use-gl=swiftshader','--enable-unsafe-swiftshader','--ignore-gpu-blocklist']});
for(const mode of (process.argv[2]||'file,url').split(',')){
 const c=await b.newContext({viewport:{width:1300,height:850},acceptDownloads:true}),p=await c.newPage();const errs=[];p.on('pageerror',e=>errs.push(e.message));p.on('dialog',d=>d.accept());
 await c.route(u=>!u.href.startsWith('http://localhost:8942'),r=>r.request().url().split('?')[0]==URLP?r.fulfill({body:fs.readFileSync(PLUG),contentType:'text/plain',headers:{'access-control-allow-origin':'*'}}):r.abort());
 const open=async()=>{await p.goto('http://localhost:8942/');await p.waitForFunction(()=>window.Plugins&&window.BarItems&&BarItems.load_plugin&&window.Formats&&Formats.skin,{timeout:40000});await p.waitForTimeout(2000)};
 await open();
 await p.evaluate(()=>BarItems.plugins_window.trigger());await p.waitForTimeout(500);
 if(mode=='file'){const fc=p.waitForEvent('filechooser');await p.evaluate(()=>BarItems.load_plugin.trigger());await(await fc).setFiles(PLUG)}
 else{await p.evaluate(()=>BarItems.load_plugin_from_url.trigger());await p.waitForTimeout(300);await p.keyboard.type(URLP);await p.keyboard.press('Enter')}
 await p.waitForTimeout(1500);check(mode+': plugin loads',await p.evaluate(()=>!!BarItems.export_mineimator_model&&Plugins.registered.mineimator_exporter?.installed));
 await open();check(mode+': still there after reloading the page',await p.evaluate(()=>!!BarItems.export_mineimator_model));
 await p.evaluate(()=>Dialog.open?.close?.());
 await p.evaluate(async()=>{newProject(Formats.free);Project.name='hero';const cv=document.createElement('canvas');cv.width=cv.height=64;const x=cv.getContext('2d');x.fillStyle='#c33';x.fillRect(0,0,64,64);x.clearRect(40,8,3,3);const t=new Texture({name:'skin.png'}).fromDataURL(cv.toDataURL());t.add(false);await new Promise(r=>setTimeout(r,400));t.uv_width=t.uv_height=64;
  const g=new Group({name:'head',origin:[0,24,0]}).addTo('root').init();for(const [n,i,u] of [['Head',0,[0,0]],['Hat Layer',.5,[32,0]]]){const k=new Cube({name:n,box_uv:true,from:[-4,24,-4],to:[4,32,4],inflate:i,uv_offset:u}).addTo(g).init();for(const f in k.faces)k.faces[f].texture=t.uuid}
  const m=new Mesh({name:'cone',vertices:{}}),v=m.addVertices([0,40,0],[-3,33,-3],[3,33,-3],[0,33,4]);for(const f of [[0,2,1],[0,3,2],[0,1,3]])m.addFaces(new MeshFace(m,{vertices:f.map(i=>v[i]),uv:{[v[f[0]]]:[4,0],[v[f[1]]]:[8,8],[v[f[2]]]:[0,8]},texture:t.uuid}));m.addTo(g).init();Canvas.updateAll()});
 // Real clicks: File > Export > Export Mine-imator Model > Confirm
 await p.locator('#menu_bar li',{hasText:/^File$/}).first().click();await p.waitForTimeout(300);await p.locator('.contextMenu li',{hasText:/^\s*(\S+\s+)?Export/}).filter({hasText:'Mine-imator'}).first().hover().catch(()=>{});
 let hit=p.locator('.contextMenu li',{hasText:'Export Mine-imator Model'}).last();if(!await hit.isVisible())await p.locator('.contextMenu > li[menu_item=export], .contextMenu > li',{hasText:'Export'}).first().hover();await p.waitForTimeout(300);await hit.click();await p.waitForTimeout(400);
 const dl=p.waitForEvent('download',{timeout:15000});await p.locator('dialog:visible button.confirm_btn, dialog:visible button',{hasText:'Confirm'}).first().click();const d=await dl,z=path.join(os.tmpdir(),mode+'.zip');await d.saveAs(z);check(mode+': downloads '+d.suggestedFilename(),d.suggestedFilename()=='hero.zip');
 const out=path.join(os.tmpdir(),'x_'+mode);fs.rmSync(out,{recursive:true,force:true});require('child_process').execFileSync('unzip',['-q',z,'-d',out]);const files=fs.readdirSync(out);const j=JSON.parse(fs.readFileSync(path.join(out,'hero.mimodel')));const refs=new Set([j.texture]);(function w(a){for(const q of a){for(const s of q.shapes||[])if(s.texture)refs.add(s.texture);w(q.parts||[])}})(j.parts);
 check(mode+': every texture the model names is in the zip ('+files.join(', ')+')',[...refs].every(r=>files.includes(r)&&fs.readFileSync(path.join(out,r)).subarray(1,4)=='PNG'));
 check(mode+': 3D layer and mesh present',j.parts[0].shapes.filter(s=>s['3d']).length==6&&refs.size==2);
 console.log('  page errors:',[...new Set(errs)].filter(e=>e!='Object').slice(0,4));await c.close()}
await b.close();srv.close()})().catch(e=>{console.error(e);process.exit(1)});
