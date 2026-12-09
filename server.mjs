import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { resolve, extname, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, scrypt as scryptCallback, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';

const root = fileURLToPath(new URL('.', import.meta.url));
const dataDir = join(root, 'data');
await mkdir(dataDir, { recursive: true });
const databasePath=process.env.DB_PATH||join(dataDir,'mututsva.sqlite');
await mkdir(dirname(databasePath),{recursive:true});
const db = new DatabaseSync(databasePath);
db.exec(`PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS stations (id TEXT PRIMARY KEY, name TEXT NOT NULL, currency TEXT NOT NULL DEFAULT 'USD', tolerance REAL NOT NULL DEFAULT 150, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, role TEXT NOT NULL, salt TEXT NOT NULL, password_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, station_id TEXT REFERENCES stations(id));
  CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS records (collection TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(collection,id));
  CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, user_name TEXT NOT NULL, event TEXT NOT NULL, created_at TEXT NOT NULL, station_id TEXT);
  CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
`);
const stationContext = new AsyncLocalStorage();
const hasColumn = (table, column) => db.prepare(`PRAGMA table_info(${table})`).all().some(row => row.name === column);
if (!hasColumn('users', 'station_id')) db.exec('ALTER TABLE users ADD COLUMN station_id TEXT REFERENCES stations(id)');
if (!hasColumn('audit', 'station_id')) db.exec('ALTER TABLE audit ADD COLUMN station_id TEXT');
const legacySettings = db.prepare("SELECT data FROM records WHERE collection='settings' AND id='station'").get();
let firstStation = db.prepare('SELECT * FROM stations ORDER BY created_at,id LIMIT 1').get();
if (!firstStation) {
  const old = legacySettings ? JSON.parse(legacySettings.data) : {};
  firstStation = { id: 'STN-MAIN', name: old.station || 'Mututsva Station', currency: old.currency || 'USD', tolerance: old.tolerance || 150, active: 1, created_at: new Date().toISOString() };
  db.prepare('INSERT INTO stations(id,name,currency,tolerance,active,created_at) VALUES(?,?,?,?,?,?)').run(firstStation.id, firstStation.name, firstStation.currency, firstStation.tolerance, firstStation.active, firstStation.created_at);
}
if (!hasColumn('records', 'station_id')) {
  db.exec('ALTER TABLE records RENAME TO records_legacy; CREATE TABLE records (station_id TEXT NOT NULL REFERENCES stations(id), collection TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(station_id,collection,id));');
  db.prepare('INSERT INTO records(station_id,collection,id,data) SELECT ?,collection,id,data FROM records_legacy').run(firstStation.id);
  db.exec('DROP TABLE records_legacy');
}
db.prepare("UPDATE users SET station_id=? WHERE station_id IS NULL AND role<>'System Administrator'").run(firstStation.id);
db.prepare('UPDATE audit SET station_id=? WHERE station_id IS NULL').run(firstStation.id);
db.exec('CREATE INDEX IF NOT EXISTS users_station ON users(station_id); CREATE INDEX IF NOT EXISTS audit_station ON audit(station_id,seq);');
const currentStationId = () => stationContext.getStore() || firstStation.id;
const roles = ['System Administrator','Station Manager','Supervisor','Cashier','Fuel Attendant','Accountant'];
const permissions = {
  sale:['Station Manager','Cashier'],
  delivery:['Station Manager','Supervisor'],
  approveDelivery:['Station Manager'],
  measurement:['Station Manager','Supervisor'],
  adjustment:['Station Manager','Supervisor'],
  approveAdjustment:['Station Manager'],
  shiftOpen:['Station Manager','Supervisor'],
  shiftClose:['Station Manager','Supervisor'],
  shiftReview:['Station Manager'],
  expense:['Station Manager','Accountant'],
  configure:['Station Manager'],
  user:['System Administrator'],
  saleReversal:['Station Manager','Supervisor','Cashier'],
  approveSaleReversal:['Station Manager']
};
const scrypt = promisify(scryptCallback);
const json = (res,status,body,headers={}) => {res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...headers});res.end(JSON.stringify(body))};
const parseCookies = header => Object.fromEntries((header||'').split(';').map(part=>part.trim().split('=').map(decodeURIComponent)).filter(pair=>pair.length===2));
const getBody = req => new Promise((resolveBody,reject)=>{let raw='',size=0;req.on('data',chunk=>{size+=chunk.length;if(size>1_000_000){reject(new Error('Request too large'));req.destroy();return}raw+=chunk});req.on('end',()=>{try{resolveBody(raw?JSON.parse(raw):{})}catch{reject(new Error('Invalid JSON body'))}});req.on('error',reject)});
const newId = prefix => `${prefix}-${randomBytes(4).toString('hex').toUpperCase()}`;
const insertRecord = db.prepare('INSERT INTO records(station_id,collection,id,data) VALUES(?,?,?,?)');
const updateRecord = db.prepare('UPDATE records SET data=? WHERE station_id=? AND collection=? AND id=?');
const readRecord = db.prepare('SELECT data FROM records WHERE station_id=? AND collection=? AND id=?');
const allRecords = db.prepare('SELECT id,data FROM records WHERE station_id=? AND collection=?');
function put(collection,record){const stationId=currentStationId(),exists=readRecord.get(stationId,collection,record.id);if(exists)updateRecord.run(JSON.stringify(record),stationId,collection,record.id);else insertRecord.run(stationId,collection,record.id,JSON.stringify(record));}
function get(collection,id){const row=readRecord.get(currentStationId(),collection,id);return row?JSON.parse(row.data):null;}
function list(collection){return allRecords.all(currentStationId(),collection).map(row=>JSON.parse(row.data));}
function audit(user,event,stationId=currentStationId()){db.prepare('INSERT INTO audit(user_id,user_name,event,created_at,station_id) VALUES(?,?,?,?,?)').run(user?.id||null,user?.name||'System',event,new Date().toISOString(),stationId);}
function getState(user){const role=user?.role;const isAttendant=role==='Fuel Attendant';const stationId=currentStationId();const station=db.prepare('SELECT * FROM stations WHERE id=?').get(stationId);const settings=get('settings','station')||{id:'station',station:station?.name||'Mututsva Station',currency:station?.currency||'USD',tolerance:station?.tolerance||150};const sales=list('sales');const state={settings,selectedStationId:stationId,stations:role==='System Administrator'?db.prepare('SELECT id,name,currency,tolerance,active,created_at FROM stations ORDER BY name').all():undefined,fuel:list('fuel'),suppliers:list('suppliers').map(s=>s.name),purchaseOrders:list('purchaseOrders'),deliveries:list('deliveries'),measurements:list('measurements'),sales,customers:list('customers'),repayments:list('repayments'),stockLedger:list('stockLedger'),saleReversals:list('saleReversals'),shifts:list('shifts').map(s=>({...s,sales:isAttendant?[]:sales.filter(x=>x.shiftId===s.id)})),expenses:list('expenses'),adjustments:list('adjustments'),employees:list('employees'),pumps:list('pumps'),audit:db.prepare('SELECT event AS text,created_at AS time,user_name AS user FROM audit WHERE station_id=? ORDER BY seq DESC LIMIT 30').all(stationId).map(a=>({...a,time:new Date(a.time).toLocaleString()})),users:role==='System Administrator'?db.prepare('SELECT u.id,u.name,u.email,u.role,u.active,u.created_at,u.station_id,st.name AS station_name FROM users u LEFT JOIN stations st ON st.id=u.station_id ORDER BY u.name').all():undefined,me:user?{id:user.id,name:user.name,email:user.email,role:user.role,stationId:user.station_id||null}:null};if(role==='Cashier'){state.purchaseOrders=[];state.deliveries=[];state.measurements=[];state.shifts=[];state.expenses=[];state.adjustments=[];state.audit=[]}else if(isAttendant){state.purchaseOrders=[];state.deliveries=[];state.measurements=[];state.sales=[];state.expenses=[];state.adjustments=[];state.audit=[]}else if(role==='Accountant'){state.measurements=[];state.shifts=[];state.adjustments=[];state.audit=[]}else if(role==='Supervisor'){state.expenses=[];state.customers=[];state.repayments=[];state.stockLedger=[]}if(role==='Cashier')state.stockLedger=[];return state;}
function getPlatformState(user){return {settings:{station:'Platform administration',currency:'USD'},stations:db.prepare('SELECT id,name,currency,active,created_at FROM stations ORDER BY name').all(),users:db.prepare('SELECT u.id,u.name,u.email,u.role,u.active,u.created_at,u.station_id,st.name AS station_name FROM users u LEFT JOIN stations st ON st.id=u.station_id ORDER BY u.name').all(),me:{id:user.id,name:user.name,email:user.email,role:user.role,stationId:null}};}
function stateFor(user){return user?.role==='System Administrator'?getPlatformState(user):getState(user);}
function seedBase(){if(get('settings','station'))return;const station=db.prepare('SELECT * FROM stations WHERE id=?').get(currentStationId());put('settings',{id:'station',station:station?.name||'Mututsva Station',currency:station?.currency||'USD',tolerance:station?.tolerance||150});[
  {id:'petrol',name:'Petrol',price:1.48,stock:0,capacity:20000,color:'#4b966b'},
  {id:'diesel',name:'Diesel',price:1.52,stock:0,capacity:15000,color:'#d1a04a'},
  {id:'blend',name:'Blend',price:1.42,stock:0,capacity:8000,color:'#7398a0'}
].forEach(x=>put('fuel',x));['Petrotrade','No. 1 Fuel','Puma Energy'].forEach(name=>put('suppliers',{id:newId('SUP'),name}));}
seedBase();
function fail(status,message){const e=new Error(message);e.status=status;throw e;}
function assertRole(user,permission){if(!user||!permissions[permission]?.includes(user.role))fail(403,'Your account does not have permission to do that.');}
function assertText(v,label,max=180){const s=String(v??'').trim();if(!s||s.length>max)fail(400,`${label} is required (up to ${max} characters).`);return s;}
function num(v,label,{min=0,max=1e9}={}){const n=Number(v);if(!Number.isFinite(n)||n<min||n>max)fail(400,`${label} must be between ${min} and ${max}.`);return n;}
const amountOf=s=>Number(s.litres||0)*Number(s.price||0);
const localDate=()=>new Intl.DateTimeFormat('en-CA',{timeZone:process.env.STATION_TIME_ZONE||'Africa/Johannesburg'}).format(new Date());
const atomic = fn => {db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result}catch(error){db.exec('ROLLBACK');throw error}};
const loginFailures=new Map();
function stockChange(fuelId,delta,{kind,reference,user}={}){const fuel=get('fuel',fuelId);if(!fuel)fail(404,'Fuel product was not found.');const before=fuel.stock,next=before+delta;if(next<0)fail(409,'Calculated stock cannot become negative.');if(next>fuel.capacity)fail(409,'The transaction would exceed tank capacity.');fuel.stock=next;put('fuel',fuel);put('stockLedger',{id:newId('ST'),fuel:fuelId,kind,reference,delta,before,after:next,recordedBy:user?.name||'System',recordedAt:new Date().toISOString()});}
function validateStationLogo(value){const logo=String(value||'').trim();if(!logo)return null;if(logo.length>550_000)fail(413,'Logo must be no larger than 400 KB.');const match=/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(logo);if(!match)fail(400,'Upload a PNG, JPG, or WebP image.');const bytes=Buffer.from(match[2],'base64');if(bytes.length>400*1024||bytes.toString('base64')!==match[2])fail(400,'Logo must be a valid image no larger than 400 KB.');const valid=match[1]==='png'?bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):match[1]==='jpeg'?bytes[0]===255&&bytes[1]===216&&bytes[2]===255:bytes.length>=12&&bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP';if(!valid)fail(400,'The uploaded file does not match its image type.');return logo;}
async function action(user,body){
  const type=assertText(body.type,'Action type',40);
  if(type==='station'){
    assertRole(user,'user');
    const name=assertText(body.name,'Service station name',100);
    const currency=assertText(body.currency||'USD','Currency',3).toUpperCase();
    if(!/^[A-Z]{3}$/.test(currency))fail(400,'Currency must be a three-letter code.');
    if(db.prepare('SELECT 1 FROM stations WHERE lower(name)=lower(?)').get(name))fail(409,'A station with this name already exists.');
    const station={id:newId('STN'),name,currency,tolerance:150,active:1,created_at:new Date().toISOString()};
    db.prepare('INSERT INTO stations(id,name,currency,tolerance,active,created_at) VALUES(?,?,?,?,?,?)').run(station.id,station.name,station.currency,station.tolerance,station.active,station.created_at);
    stationContext.run(station.id,()=>seedBase());
    audit(user,`Service station added · ${name}`,null);
    return getPlatformState(user);
  }
  if(type==='user'){
    assertRole(user,'user');
    const name=assertText(body.name,'Name',100);
    const email=assertText(body.email,'Email',200).toLowerCase();
    const role=assertText(body.role,'Role',60);
    const password=String(body.password||'');
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))fail(400,'Enter a valid email address.');
    if(!roles.includes(role))fail(400,'Choose a supported role.');
    if(password.length<12||password.length>128)fail(400,'Password must be between 12 and 128 characters.');
    const stationId=role==='System Administrator'?null:assertText(body.stationId||currentStationId(),'Service station');
    if(stationId&&!db.prepare('SELECT 1 FROM stations WHERE id=? AND active=1').get(stationId))fail(400,'Choose an active service station for this account.');
    const salt=randomBytes(16).toString('hex');
    const id=newId('USR');
    const hash=(await scrypt(password,salt,64)).toString('hex');
    try{db.prepare('INSERT INTO users(id,name,email,role,salt,password_hash,created_at,station_id) VALUES(?,?,?,?,?,?,?,?)').run(id,name,email,role,salt,hash,new Date().toISOString(),stationId)}
    catch(e){if(String(e.message).includes('UNIQUE'))fail(409,'That email address already has an account.');throw e}
    audit(user,`User account created · ${email} · ${role}`,null);
    return getPlatformState(user);
  }
  if(type==='userPassword'){
    assertRole(user,'user');
    const id=assertText(body.id,'User');
    const newSecret=String(body.password||'');
    if(newSecret.length<12||newSecret.length>128)fail(400,'Password must be between 12 and 128 characters.');
    const target=db.prepare('SELECT id,email FROM users WHERE id=?').get(id);
    if(!target)fail(404,'User not found.');
    const salt=randomBytes(16).toString('hex');
    const hash=(await scrypt(newSecret,salt,64)).toString('hex');
    db.prepare('UPDATE users SET salt=?,password_hash=? WHERE id=?').run(salt,hash,id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
    audit(user,`Password reset · ${target.email}`,null);
    return getPlatformState(user);
  }
  if(type==='employee'){
    assertRole(user,'configure');
    const employeeId=assertText(body.id||newId('EMP'),'Employee');
    put('employees',{id:employeeId,name:assertText(body.name,'Employee name',100),email:String(body.email||'').trim().slice(0,200),phone:String(body.phone||'').trim().slice(0,40),role:assertText(body.role||'Employee','Job role',60),active:body.active!==false,updatedAt:new Date().toISOString()});
    audit(user,`Employee record saved · ${assertText(body.name,'Employee name',100)}`);
    return getState(user);
  }
  if(type==='pump'){
    assertRole(user,'configure');
    const pumpId=assertText(body.id||newId('PMP'),'Pump');
    const fuel=get('fuel',assertText(body.fuel,'Fuel product'));
    if(!fuel)fail(404,'Fuel product was not found.');
    put('pumps',{id:pumpId,name:assertText(body.name,'Pump name',60),fuel:fuel.id,active:body.active!==false,updatedAt:new Date().toISOString()});
    audit(user,`Pump record saved · ${assertText(body.name,'Pump name',60)}`);
    return getState(user);
  }
  return atomic(()=>{
  if(type==='purchaseOrder'){
    assertRole(user,'delivery');const supplier=assertText(body.supplier,'Supplier');if(!list('suppliers').some(s=>s.name===supplier))fail(400,'Choose a configured supplier.');const f=get('fuel',assertText(body.fuel,'Fuel product'));if(!f)fail(404,'Fuel product was not found.');put('purchaseOrders',{id:newId('PO'),supplier,fuel:f.id,quantity:num(body.quantity,'Ordered quantity',{min:.1,max:f.capacity}),cost:num(body.cost,'Agreed purchase price',{min:.01,max:10000}),date:assertText(body.date,'Order date',20),reference:String(body.reference||'').slice(0,120),notes:String(body.notes||'').slice(0,500),status:'Pending approval',received:0,requestedBy:user.name,createdAt:new Date().toISOString()});audit(user,`Purchase order requested ? ${supplier} ? ${f.name}`);
  }else if(type==='purchaseOrderReview'){
    assertRole(user,'approveDelivery');const po=get('purchaseOrders',assertText(body.id,'Purchase order'));if(!po||po.status!=='Pending approval')fail(409,'Purchase order is not awaiting approval.');if(!['Approved','Rejected'].includes(body.outcome))fail(400,'Choose an approval outcome.');if(body.outcome==='Rejected')po.reviewNote=assertText(body.note,'Rejection reason',500);else po.reviewNote=String(body.note||'').slice(0,500);po.status=body.outcome;po.reviewedBy=user.name;po.reviewedAt=new Date().toISOString();put('purchaseOrders',po);audit(user,`Purchase order ${po.id} ${po.status.toLowerCase()}`);
  }else if(type==='sale'){
    assertRole(user,'sale');const f=get('fuel',assertText(body.fuel,'Fuel product'));if(!f)fail(404,'Fuel product was not found.');const litres=num(body.litres,'Litres',{min:0.01,max:100000}),price=f.price;const method=assertText(body.method,'Payment method',40),pump=assertText(body.pump,'Pump');if(!['Cash','Bank card','Mobile money','Bank transfer','Customer credit'].includes(method))fail(400,'Unsupported payment method.');if(litres>f.stock)fail(409,'Sale exceeds calculated available stock.');const shift=list('shifts').find(s=>s.pump===pump&&s.fuel===f.id&&s.status==='Open');if(!shift)fail(409,'Open a matching pump shift before recording sales for this pump.');const record={id:newId('TX'),shiftId:shift.id,fuel:f.id,litres,price,method,customer:assertText(body.customer||'Walk-in','Customer'),pump,date:localDate(),time:new Date().toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})};if(method==='Customer credit'){const customer=list('customers').find(c=>c.name.toLowerCase()===record.customer.toLowerCase()&&c.active!==false);if(!customer)fail(400,'Customer credit requires an active registered account.');const balance=list('sales').filter(x=>x.method==='Customer credit'&&x.customerId===customer.id&&!x.reversedAt).reduce((a,x)=>a+amountOf(x),0)-list('repayments').filter(x=>x.customerId===customer.id).reduce((a,x)=>a+x.amount,0);if(balance+litres*price>customer.creditLimit)fail(409,'This sale would exceed the customer credit limit.');record.customerId=customer.id;}stockChange(f.id,-litres,{kind:'POS sale',reference:record.id,user});put('sales',record);audit(user,`Sale ${record.id} recorded · ${method}`);
  }else if(type==='delivery'){
    assertRole(user,'delivery');const order=get('purchaseOrders',assertText(body.orderId,'Approved purchase order'));if(!order||order.status==='Pending approval'||order.status==='Rejected'||order.status==='Received')fail(409,'Choose an approved purchase order with quantity remaining.');const supplier=assertText(body.supplier,'Supplier');if(supplier!==order.supplier||body.fuel!==order.fuel)fail(400,'Supplier and fuel must match the purchase order.');if(!list('suppliers').some(s=>s.name===supplier))fail(400,'Choose a configured supplier.');const f=get('fuel',assertText(body.fuel,'Fuel product'));if(!f)fail(404,'Fuel product was not found.');const quantity=num(body.quantity,'Quantity',{min:.1,max:f.capacity}),outstanding=order.quantity-order.received-list('deliveries').filter(x=>x.orderId===order.id&&x.status==='Pending').reduce((a,x)=>a+x.quantity,0);if(quantity>outstanding)fail(409,'Delivery exceeds the unreceived quantity on the order.');const record={id:newId('DL'),orderId:order.id,supplier,fuel:f.id,quantity,cost:num(body.cost,'Purchase price',{min:.01,max:10000}),date:assertText(body.date,'Delivery date',20),invoice:String(body.invoice||'').slice(0,100),notes:String(body.notes||'').slice(0,500),status:'Pending'};put('deliveries',record);audit(user,`Delivery ${record.id} recorded · awaiting approval`);
  }else if(type==='deliveryReview'){
    assertRole(user,'approveDelivery');const d=get('deliveries',assertText(body.id,'Delivery'));if(!d||d.status!=='Pending')fail(409,'Delivery is not awaiting review.');const result=body.outcome;if(!['Approved','Rejected'].includes(result))fail(400,'Choose an approval outcome.');const note=result==='Rejected'?assertText(body.note,'Rejection reason',500):String(body.note||'').slice(0,500);if(result==='Approved'){stockChange(d.fuel,d.quantity,{kind:'Approved delivery',reference:d.id,user});const order=get('purchaseOrders',d.orderId);if(order){order.received=Number(order.received||0)+d.quantity;order.status=order.received>=order.quantity?'Received':'Partially received';put('purchaseOrders',order);}}d.status=result;d.reviewNote=note;d.reviewedBy=user.name;d.reviewedAt=new Date().toISOString();put('deliveries',d);audit(user,`Delivery ${d.id} ${result.toLowerCase()}`);
  }else if(type==='measurement'){
    assertRole(user,'measurement');const f=get('fuel',assertText(body.fuel,'Fuel product'));if(!f)fail(404,'Fuel product was not found.');const date=new Date(body.date);if(Number.isNaN(date.getTime()))fail(400,'Enter a valid measurement date and time.');const quantity=num(body.quantity,'Measured quantity',{max:f.capacity*1.2});const r={id:newId('TM'),fuel:f.id,quantity,date:String(body.date).slice(0,10),time:date.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}),note:String(body.note||'').slice(0,500),variance:f.stock-quantity,recordedBy:user.name};put('measurements',r);audit(user,`Tank measurement recorded for ${f.name}`);
  }else if(type==='adjustment'){
    assertRole(user,'adjustment');const f=get('fuel',assertText(body.fuel,'Fuel product'));if(!f)fail(404,'Fuel product was not found.');const r={id:newId('AD'),fuel:f.id,quantity:num(body.quantity,'Adjustment',{min:-f.capacity,max:f.capacity}),reason:assertText(body.reason,'Reason',500),date:localDate(),status:'Pending',requestedBy:user.name};if(r.quantity===0)fail(400,'Adjustment cannot be zero.');put('adjustments',r);audit(user,`Stock adjustment requested for ${f.name}`);
  }else if(type==='adjustmentReview'){
    assertRole(user,'approveAdjustment');const a=get('adjustments',assertText(body.id,'Adjustment'));if(!a||a.status!=='Pending')fail(409,'Adjustment is not awaiting review.');if(body.outcome==='Approved')stockChange(a.fuel,a.quantity,{kind:'Approved adjustment',reference:a.id,user});else if(body.outcome!=='Rejected')fail(400,'Choose an approval outcome.');if(body.outcome==='Rejected')a.reviewNote=assertText(body.note,'Rejection reason',500);a.status=body.outcome;a.reviewedBy=user.name;a.reviewedAt=new Date().toISOString();put('adjustments',a);audit(user,`Stock adjustment ${a.status.toLowerCase()} · ${fuelName(a.fuel)}`);
  }else if(type==='shiftOpen'){
    assertRole(user,'shiftOpen');const pump=assertText(body.pump,'Pump',40);if(list('shifts').some(s=>s.pump===pump&&s.status==='Open'))fail(409,'That pump already has an open shift.');const f=get('fuel',assertText(body.fuel,'Fuel product'));if(!f)fail(404,'Fuel product was not found.');const r={id:newId('SH'),attendant:assertText(body.attendant,'Attendant'),pump,fuel:f.id,price:f.price,opening:num(body.opening,'Opening meter'),closing:null,status:'Open',date:assertText(body.date,'Shift date',20),opened:assertText(body.time,'Opening time',20),collections:{}};put('shifts',r);audit(user,`Shift ${r.id} opened · ${pump} · ${r.attendant}`);
  }else if(type==='shiftClose'){
    assertRole(user,'shiftClose');const s=get('shifts',assertText(body.id,'Shift'));if(!s||s.status!=='Open')fail(409,'Shift is not open.');const closing=num(body.closing,'Closing meter');if(closing<s.opening)fail(400,'Closing meter cannot be below opening meter.');s.closing=closing;s.closed=assertText(body.closed,'Closing time',20);s.collections={};for(const m of ['Cash','Bank card','Mobile money','Bank transfer','Customer credit'])s.collections[m]=num(body.collections?.[m]||0,`${m} collection`);s.note=String(body.note||'').slice(0,500);s.status='Pending review';put('shifts',s);audit(user,`Shift ${s.id} closed · pending manager review`);
  }else if(type==='shiftReview'){
    assertRole(user,'shiftReview');const s=get('shifts',assertText(body.id,'Shift'));if(!s||s.status!=='Pending review')fail(409,'Shift is not awaiting review.');if(!['Closed','Pending review'].includes(body.outcome))fail(400,'Choose an outcome.');const expected=(s.closing-s.opening)*(s.price||get('fuel',s.fuel)?.price||0),collected=Object.values(s.collections||{}).reduce((a,b)=>a+Number(b||0),0);const note=String(body.note||'').trim();if(Math.abs(expected-collected)>1&&!note)fail(400,'A reconciliation variance requires review notes.');s.note=note;s.status=body.outcome;s.reviewedBy=user.name;s.reviewedAt=new Date().toISOString();put('shifts',s);audit(user,`Shift ${s.id} ${s.status==='Closed'?'approved and closed':'returned for follow-up'}`);
  }else if(type==='saleReversal'){
    assertRole(user,'saleReversal');const sale=get('sales',assertText(body.id,'Sale'));if(!sale||sale.reversedAt)fail(409,'Sale not found or already reversed.');if(list('saleReversals').some(r=>r.saleId===sale.id&&r.status==='Pending'))fail(409,'A reversal request is already pending for this sale.');put('saleReversals',{id:newId('RV'),saleId:sale.id,reason:assertText(body.reason,'Reversal reason',500),status:'Pending',requestedBy:user.name,requestedAt:new Date().toISOString()});audit(user,`Reversal requested for sale ${sale.id}`);
  }else if(type==='saleReversalReview'){
    assertRole(user,'approveSaleReversal');const r=get('saleReversals',assertText(body.id,'Reversal request'));if(!r||r.status!=='Pending')fail(409,'Reversal is not awaiting review.');const sale=get('sales',r.saleId);if(!sale||sale.reversedAt)fail(409,'Sale was already reversed.');if(!['Approved','Rejected'].includes(body.outcome))fail(400,'Choose an approval outcome.');if(body.outcome==='Rejected')r.reviewNote=assertText(body.note,'Rejection reason',500);else{sale.reversedAt=new Date().toISOString();sale.reversedBy=user.name;put('sales',sale);if(body.restoreStock===true)stockChange(sale.fuel,sale.litres,{kind:'Approved sale reversal (undispensed fuel)',reference:sale.id,user});r.stockRestored=body.restoreStock===true;r.reviewNote=String(body.note||'').slice(0,500);}r.status=body.outcome;r.reviewedBy=user.name;r.reviewedAt=new Date().toISOString();put('saleReversals',r);audit(user,`Sale ${sale.id} reversal ${r.status.toLowerCase()}`);
  }else if(type==='customer'){
    assertRole(user,'configure');const name=assertText(body.name,'Customer name',120),contact=String(body.contact||'').trim().slice(0,160),creditLimit=num(body.creditLimit,'Credit limit',{max:1e9});if(list('customers').some(c=>c.name.toLowerCase()===name.toLowerCase()))fail(409,'A customer with this name already exists.');put('customers',{id:newId('CUS'),name,contact,creditLimit,active:true,createdAt:new Date().toISOString(),createdBy:user.name});audit(user,`Credit customer account created ? ${name}`);
  }else if(type==='repayment'){
    assertRole(user,'expense');const customer=list('customers').find(c=>c.id===assertText(body.customerId,'Customer')&&c.active!==false);if(!customer)fail(404,'Active customer account was not found.');const balance=list('sales').filter(x=>x.method==='Customer credit'&&x.customerId===customer.id&&!x.reversedAt).reduce((a,x)=>a+amountOf(x),0)-list('repayments').filter(x=>x.customerId===customer.id).reduce((a,x)=>a+x.amount,0);const amount=num(body.amount,'Repayment amount',{min:.01});if(amount>balance)fail(409,'Repayment cannot exceed the outstanding balance.');put('repayments',{id:newId('RP'),customerId:customer.id,customer:customer.name,amount,method:assertText(body.method,'Payment method',40),reference:String(body.reference||'').slice(0,120),date:assertText(body.date,'Payment date',20),recordedBy:user.name,recordedAt:new Date().toISOString()});audit(user,`Customer repayment recorded ? ${customer.name} ? ${amount.toFixed(2)}`);
  }else if(type==='expense'){
    assertRole(user,'expense');const r={id:newId('EX'),description:assertText(body.description,'Description'),category:assertText(body.category,'Category',50),amount:num(body.amount,'Amount',{min:.01}),date:assertText(body.date,'Expense date',20),note:String(body.note||'').slice(0,500),status:'Recorded'};put('expenses',r);audit(user,`Expense recorded · $${r.amount.toFixed(2)}`);
  }else if(type==='fuelUpdate'){
    assertRole(user,'configure');const f=get('fuel',assertText(body.id,'Fuel product'));if(!f)fail(404,'Fuel product was not found.');f.name=assertText(body.name,'Product name',50);f.price=num(body.price,'Selling price',{min:.01,max:10000});f.capacity=num(body.capacity,'Tank capacity',{min:1,max:1e7});f.color=String(body.color||f.color).slice(0,20);if(f.stock>f.capacity)fail(409,'Tank capacity cannot be lower than current stock.');put('fuel',f);audit(user,`Fuel product settings updated · ${f.name}`);
  }else if(type==='stationLogo'){
    assertRole(user,'configure');const s=get('settings','station')||{id:'station',station:firstStation.name,currency:firstStation.currency,tolerance:firstStation.tolerance};s.logo=validateStationLogo(body.logo);put('settings',s);audit(user,s.logo?'Station logo updated':'Station logo removed');
  }else if(type==='userAccess'){
    assertRole(user,'user');const id=assertText(body.id,'User');if(id===user.id)fail(400,'You cannot change your own account access.');const target=db.prepare('SELECT id,role,active,email FROM users WHERE id=?').get(id);if(!target)fail(404,'User not found.');const role=assertText(body.role,'Role',60);if(!roles.includes(role))fail(400,'Choose a supported role.');const stationId=role==='System Administrator'?null:assertText(body.stationId,'Service station');if(stationId&&!db.prepare('SELECT 1 FROM stations WHERE id=? AND active=1').get(stationId))fail(400,'Choose an active service station for this account.');if(target.active&&target.role==='System Administrator'&&role!=='System Administrator'&&db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='System Administrator' AND active=1").get().n<=1)fail(409,'At least one active platform administrator must remain.');db.prepare('UPDATE users SET role=?,station_id=? WHERE id=?').run(role,stationId,id);db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);audit(user,`Account access updated · ${target.email} · ${role}`,null);
  }else if(type==='supplier'){
    assertRole(user,'configure');const name=assertText(body.name,'Supplier',100);if(list('suppliers').some(x=>x.name.toLowerCase()===name.toLowerCase()))fail(409,'Supplier already exists.');put('suppliers',{id:newId('SUP'),name});audit(user,`Supplier added · ${name}`);
  }else if(type==='settings'){
    assertRole(user,'configure');const s=get('settings','station');s.station=assertText(body.station,'Station name',100);s.currency=assertText(body.currency,'Currency',3).toUpperCase();if(!/^[A-Z]{3}$/.test(s.currency))fail(400,'Currency must be a three-letter code.');s.tolerance=num(body.tolerance,'Tank variance tolerance',{max:100000});put('settings',s);db.prepare('UPDATE stations SET name=?,currency=?,tolerance=? WHERE id=?').run(s.station,s.currency,s.tolerance,currentStationId());audit(user,'Station settings updated');
  }else if(type==='userStatus'){
    assertRole(user,'user');const id=assertText(body.id,'User');if(id===user.id)fail(400,'You cannot deactivate your own account.');if(typeof body.active !== 'boolean')fail(400,'Choose whether the account should be active.');const target=db.prepare('SELECT id,role,active FROM users WHERE id=?').get(id);if(!target)fail(404,'User not found.');if(target.active&&target.role==='System Administrator'&&!body.active&&db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='System Administrator' AND active=1").get().n<=1)fail(409,'At least one active platform administrator must remain.');db.prepare('UPDATE users SET active=? WHERE id=?').run(body.active?1:0,id);db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);audit(user,`User account ${body.active?'activated':'deactivated'} · ${id}`,null);
  }else fail(400,'Unknown action.');
  return stateFor(user);
});}
function fuelName(id){return get('fuel',id)?.name||id;}
async function route(req,res){
  const url=new URL(req.url,'http://localhost');const path=url.pathname;
  if(req.method==='GET'&&path==='/healthz'){
    let database='ok';
    try{db.prepare('SELECT 1').get()}catch(error){database='error'}
    json(res,database==='ok'?200:503,{status:database==='ok'?'ok':'degraded',database,uptimeSeconds:Math.round(process.uptime()),timestamp:new Date().toISOString()});return;
  }
  if(path.startsWith('/api/')){
    if(req.method==='POST'&&req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host)fail(403,'Cross-origin requests are not allowed.');
    if(req.method==='POST'&&req.headers['sec-fetch-site']==='cross-site')fail(403,'Cross-origin requests are not allowed.');
    let body={};if(req.method==='POST'||req.method==='PUT')body=await getBody(req);
    const cookies=parseCookies(req.headers.cookie),token=cookies.mututsva_session;
    const session=token&&db.prepare('SELECT user_id FROM sessions WHERE token_hash=? AND expires_at>?').get(createHash('sha256').update(token).digest('hex'),Date.now());
    const user=session&&db.prepare('SELECT id,name,email,role,station_id FROM users WHERE id=? AND active=1').get(session.user_id);
    const stationId=user?.role==='System Administrator'
      ? db.prepare('SELECT id FROM stations WHERE active=1 ORDER BY name LIMIT 1').get()?.id
      : (user?.station_id||firstStation.id);
    if(user&&user.role!=='System Administrator'&&!db.prepare('SELECT 1 FROM stations WHERE id=? AND active=1').get(stationId))fail(403,'This account does not have access to the selected service station.');
    return stationContext.run(stationId||firstStation.id,async()=>{
    if(req.method==='POST'&&path==='/api/password-recovery'){fail(501,'Password recovery is managed by the platform administrator in local SQLite mode.')}
    if(req.method==='GET'&&path==='/api/backup'){
      if(!user||!['System Administrator','Station Manager'].includes(user.role))fail(403,'Station backup access requires an administrator or station manager.');
      const stationId=currentStationId();
      const snapshot={format:'mututsva-station-backup',formatVersion:1,exportedAt:new Date().toISOString(),stationId,state:getState(user)};
      const station=db.prepare('SELECT name FROM stations WHERE id=?').get(stationId);
      const name=(station?.name||'station').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
      json(res,200,snapshot,{
        'Content-Disposition':`attachment; filename="mututsva-${name}-${snapshot.exportedAt.slice(0,10)}.json"`
      });return;
    }
    if(req.method==='POST'&&path==='/api/restore'){
      if(!user||!['System Administrator','Station Manager'].includes(user.role))fail(403,'Station restore access requires an administrator or station manager.');
      if(body.format !== 'mututsva-station-backup' || body.formatVersion !== 1 || !body.state || typeof body.state !== 'object') fail(400,'Choose a valid Mututsva station backup file.');
      const allowed=['settings','fuel','suppliers','purchaseOrders','deliveries','measurements','sales','customers','repayments','stockLedger','saleReversals','shifts','expenses','adjustments','employees','pumps','audit'];
      const stationId=currentStationId();
      atomic(()=>{
        db.prepare('DELETE FROM records WHERE station_id=?').run(stationId);
        for(const collection of allowed){
          const values=body.state[collection];
          if(collection==='settings'){
            put('settings',{id:'station',...values});
          }else if(collection==='suppliers'){
            if(Array.isArray(values)) values.forEach(value=>{const name=String(typeof value === 'string'?value:value?.name||'').trim();if(name)put('suppliers',{id:newId('SUP'),name});});
          }else if(Array.isArray(values)){
            for(const record of values){
              if(!record||typeof record !== 'object'||String(record.id||record.name||'').length===0)continue;
              const id=String(record.id||`${collection}-${randomBytes(4).toString('hex')}`);
              put(collection,{...record,id});
            }
          }else if(collection==='suppliers'&&Array.isArray(values)){
            values.forEach(name=>put('suppliers',{id:newId('SUP'),name:String(name)}));
          }
        }
        audit(user,'Station backup restored',stationId);
      });
      json(res,200,{state:stateFor(user)});return;
    }
    if(req.method==='GET'&&path==='/api/setup-status'){json(res,200,{needsSetup:db.prepare('SELECT COUNT(*) AS n FROM users').get().n===0});return;}
    if(req.method==='POST'&&path==='/api/setup'){
      if(db.prepare('SELECT COUNT(*) AS n FROM users').get().n!==0)fail(409,'Initial setup has already been completed.');
      const name=assertText(body.name,'Name',100);
      const email=assertText(body.email,'Email',200).toLowerCase();
      const password=String(body.password||'');
      if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))fail(400,'Enter a valid email address.');
      if(password.length<12||password.length>128)fail(400,'Password must be between 12 and 128 characters.');
      const salt=randomBytes(16).toString('hex');
      const id=newId('USR');
      const hash=(await scrypt(password,salt,64)).toString('hex');
      if(db.prepare('SELECT COUNT(*) AS n FROM users').get().n!==0)fail(409,'Initial setup has already been completed.');
      db.prepare('INSERT INTO users(id,name,email,role,salt,password_hash,created_at) VALUES(?,?,?,?,?,?,?)').run(id,name,email,'System Administrator',salt,hash,new Date().toISOString());
      const admin={id,name,email,role:'System Administrator'};
      audit(admin,'Initial system administrator configured',null);
      json(res,201,{state:getPlatformState(admin)}, {'Set-Cookie':sessionCookie(await createSession(id))});
      return;
    }
    if(req.method==='POST'&&path==='/api/login'){
      const email=String(body.email||'').toLowerCase(),key=`${req.socket.remoteAddress}:${email}`,attempt=loginFailures.get(key);if(attempt&&attempt.until>Date.now())fail(429,'Too many attempts. Wait 15 minutes before trying again.');const row=db.prepare('SELECT * FROM users WHERE email=? AND active=1').get(email);if(!row){loginFailures.set(key,{count:(attempt?.count||0)+1,until:Date.now()+15*60*1000});fail(401,'Email or password is incorrect.')}const hash=(await scrypt(String(body.password||''),row.salt,64)).toString('hex');if(!timingSafeEqual(Buffer.from(hash,'hex'),Buffer.from(row.password_hash,'hex'))){const count=(attempt?.count||0)+1;loginFailures.set(key,{count,until:Date.now()+(count>=5?15*60*1000:0)});fail(401,'Email or password is incorrect.')}loginFailures.delete(key);db.prepare('DELETE FROM sessions WHERE user_id=?').run(row.id);const state=stationContext.run(row.station_id||firstStation.id,()=>stateFor(row));json(res,200,{state}, {'Set-Cookie':sessionCookie(await createSession(row.id))});return;
    }
    if(req.method==='POST'&&path==='/api/logout'){if(token)db.prepare('DELETE FROM sessions WHERE token_hash=?').run(createHash('sha256').update(token).digest('hex'));json(res,200,{ok:true},{'Set-Cookie':'mututsva_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'});return;}
    if(req.method==='GET'&&path==='/api/state'){if(!user)fail(401,'Please sign in to continue.');json(res,200,{state:stateFor(user)});return;}
    if(req.method==='POST'&&path==='/api/action'){if(!user)fail(401,'Please sign in to continue.');if(user.role==='System Administrator'&&!['station','user','userAccess','userPassword','userStatus'].includes(body.type))fail(403,'Platform administrators can manage stations and accounts only.');json(res,200,{state:await action(user,body)});return;}
    fail(404,'API route not found.');
    });
  }
  if(path==='/'||path==='/index.html'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});createReadStream(join(root,'index.html')).pipe(res);return;}
  if(['/app.js','/styles.css','/mututsva-mark.svg'].includes(path)){const types={'.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml'};res.writeHead(200,{'Content-Type':types[extname(path)]});createReadStream(join(root,path.slice(1))).pipe(res);return;}
  res.writeHead(404,{'Content-Type':'text/plain; charset=utf-8'});res.end('Not found');
}
async function createSession(userId){const token=randomBytes(32).toString('base64url'),hash=createHash('sha256').update(token).digest('hex'),expires=Date.now()+8*60*60*1000;db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(hash,userId,expires);db.prepare('DELETE FROM sessions WHERE expires_at<?').run(Date.now());return token;}
function sessionCookie(token){return `mututsva_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`+(process.env.NODE_ENV==='production'?'; Secure':'');}
const server=createServer((req,res)=>{route(req,res).catch(error=>{const status=error.status||500;if(status===500)console.error(error);json(res,status,{error:status===500?'An unexpected server error occurred.':error.message});});});
const port=Number(process.env.PORT||3000),host=process.env.HOST||'127.0.0.1';server.listen(port,host,()=>console.log(`Mututsva FSMS is ready at http://${host}:${port}`));
process.on('SIGINT',()=>{db.close();server.close(()=>process.exit(0));});
