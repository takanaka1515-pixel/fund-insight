const test=require('node:test'),assert=require('node:assert/strict'),p=require('../performance');
const rHeader='受渡日,約定日,取引区分,口座区分,銘柄コード・ティッカー,対象証券名,単価［円/％］,数量［株/口/額面］,受渡金額（受取）,受渡金額（支払）,預り金［円］';
const mHeader='取引成立日,受渡日,取引区分,決済区分,銘柄名,口座区分,分配金コース,取引数量,約定単価,取引金額,手数料,税込分配金,所得税,地方税,受渡金額,現金残高';
const s='eMAXIS Slim 米国株式（S&P500）/再投資型';
const w='ＷＣＭ　世界成長株厳選ファンド（予想分配金提示型）';
const rline=(day,type,name=s,price='10000',qty='10000',get='-',pay='10000',account='NISA成長投資枠')=>[day,day,type,account,'-',name,price,qty,get,pay,'-'].join(',');
const mline=(day,type,qty,price,val,gross=0,cash=0)=>[day,day,type,'-',w,'特定','再投資',qty,price,val,0,gross,0,0,cash,0].join(',');
test('楽天: 日付と口座、投信名の別名、買付・売却、引用符と桁区切り',()=>{
 const {rows,ignored,invalid}=p.parse('\uFEFF'+[rHeader,rline('2026/11/01','株式投信購入（積立）',s,'"10,000"'),rline('2026/11/02','株式投信解約',s,'12000','4000','4800','-'),rline('2026/11/02','株式購入','別の株式'),rline('2026/11/02','株式投信購入','別の投信','-','-')].join('\r\n'));
 assert.equal(rows.length,2);assert.equal(ignored,1);assert.equal(invalid,1);assert.equal(rows[0].id,'sp500');assert.equal(rows[0].bucket,'nisa');
 const result=p.derive(rows,{'sp500':{'2026-11-03':13000}});
 assert.deepEqual(result.points.map(x=>[x.cost,x.value,x.pnl]),[[10000,10000,0],[6000,7200,1200],[6000,7800,1800]]);
});
test('松井: 特別分配金のみ元本控除、再投資は取得額・口数に加算',()=>{
 const {rows}=p.parse([mHeader,mline('20261101','購入',20000,10000,20000),mline('20261102','普通分配金',20000,100,200,200,170),mline('20261103','特別分配金',20000,100,200,200,200),mline('20261104','再投資',100,10000,100,120,0)].join('\n'));
 assert.equal(rows[0].id,'wcm');const res=p.derive(rows,{wcm:{'2026-11-02':9900,'2026-11-03':9800}});
 assert.deepEqual(res.points.map(x=>[x.cost,x.value,x.pnl]),[[20000,20000,0],[20000,19800,-200],[19800,19600,-200],[19900,20100,200]]);
});
test('合計に価格がない日をゼロや前日値で穴埋めしない／同一CSV再登録',()=>{
 const a=p.parse([rHeader,rline('2026/11/01','株式投信購入')].join('\n')).rows;
 const b=p.parse([mHeader,mline('20261102','購入',10000,9700,9700)].join('\n')).rows;
 assert.equal(p.merge(a,a).length,1);
 assert.equal(p.merge(a,[...a,...a]).length,2);
 const result=p.derive([...a,...b],{wcm:{'2026-11-03':11000},sp500:{'2026-11-03':11000}});
 assert.deepEqual(result.points.map(x=>[x.cost,x.value,x.pnl]),[[10000,10000,0],[19700,null,null],[19700,22000,2300]]);
});
test('口座間で原価と売却を混ぜず、残高不足なら金額は未確認',()=>{
 const r=p.parse([rHeader,rline('2026/11/01','株式投信購入'),rline('2026/11/02','株式投信解約',s,'10000','500','500','-','特定')].join('\n')).rows;
 assert.equal(p.derive(r).points.at(-1).pnl,null);
 assert.equal(p.derive(r.filter(x=>x.account.includes('NISA'))).positions[0].qty,10000);
});
test('563Aは価格を1口単位で扱い、株式一般は除外する',()=>{
 const r=p.parse([rHeader,rline('2026/11/01','株式購入','ＧＸ　ＮＡＳ１００　Ｄカバコ','900','3','-','2700')].join('\n')).rows;
 assert.equal(r[0].unit,1);assert.equal(p.derive(r,{['563a']:{'2026-11-02':1000}}).points.at(-1).pnl,300);
});
test('過去価格CSV: 再投資基準価額、単位違い、存在しない日、重複矛盾を拒否',()=>{
 assert.deepEqual(p.pricesCSV('基準日,基準価額\n2026/11/01,"10,000"',10000),{'2026-11-01':10000});
 for(const s of ['日付,分配金再投資基準価額\n2026/11/01,10000','日付,終値\n2026/11/01,900','日付,基準価額\n2026/02/30,900','日付,基準価額\n2026/11/01,900\n2026/11/01,1000'])assert.throws(()=>p.pricesCSV(s,10000));
});

test('SVG overlays a stepped acquisition line, shaded valuation and actual loss days without bridging missing quotes',()=>{
 const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
 const html=fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
 const svg=vm.runInNewContext(html.slice(html.indexOf('function perfChart('),html.indexOf('function perfHistory('))+';perfChart(points,"2026-12-02")',{points:[
  {date:'2026-12-01',cost:10000,value:12000,pnl:2000},
  {date:'2026-12-02',cost:11000,value:null,pnl:null},
  {date:'2026-12-03',cost:11000,value:10800,pnl:-200},
  {date:'2026-12-04',cost:11500,value:14500,pnl:3000}
 ]});
 assert.doesNotMatch(svg,/NaN|Infinity|undefined/);
 assert.equal([...svg.matchAll(/<svg /g)].length,1);
 const step=svg.match(/<path class="perf-cost" d="([^"]*)"/)[1];
 assert.equal([...step.matchAll(/H\d[^V]*V/g)].length,3);
 const value=[...svg.matchAll(/<path class="perf-value" d="([^"]*)"/g)];
 assert.equal(value.length,2);
 assert.doesNotMatch(value[0][1],/L/);
 assert.match(value[1][1],/L/);
 assert.equal([...svg.matchAll(/class="perf-loss-band"/g)].length,1);
 assert.equal([...svg.matchAll(/class="perf-area"/g)].length,1);
 for(const coords of [step,...value.map(x=>x[1])])for(const [,y] of coords.matchAll(/,(\d+(?:\.\d+)?)/g))assert.ok(Number(y)>=17&&Number(y)<=192);
});

test('Missing prices identify distinct products rather than count duplicate holdings',()=>{
 const rows=p.parse([rHeader,
  rline('2026/11/01','株式投信購入',s,'10000','10000','-','10000','特定'),
  rline('2026/11/01','株式投信購入')].join('\n')).rows;
 const other={...rows[0],id:'fund:sample',name:'架空投信',day:'2026-11-02'};
 const day=p.derive([...rows,other]).points.at(-1);
 assert.equal(day.missing,1);
 assert.deepEqual(day.missingNames,['eMAXIS Slim 米国株式(S&P500)']);
 assert.equal(day.value,null);
 assert.equal(day.cost,30000);
});

test('Fund price alias links saved CSV rows without rewriting their IDs',()=>{
 const match=['先進国好配当株式ファンド（３ヵ月決算型）','先進国好配当株式ファンド(3カ月決算型)'];
 assert.ok(match.every(name=>p.navId({name,id:'saved-id'})==='divdevelop'));
 for(const name of ['先進国好配当株式ファンド（年２回決算型）','先進国好配当株式ファンド（３ヵ月決算型）為替ヘッジあり'])
  assert.equal(p.navId({name,id:'saved-id'}),'saved-id');
});

test('一括: 楽天のNISA保有、現金分配の区分不明、563A配当（一般株は対象外）',()=>{
 const {rows}=p.parse([rHeader,rline('2026/11/01','株式投信購入'),
  rline('2026/11/12','投信分配金',s,'-','-','180','-'),
  rline('2026/11/12','国内株式配当金','ＧＸ　ＮＡＳ１００　Ｄカバコ','-','-','90','-'),
  rline('2026/11/12','国内株式配当金','別の株式','-','-','50','-')].join('\n'));
 const {assets,dividends}=p.bulkPlan({rows,reported:{sp500:{'2026-11-12':10800}}});
 assert.deepEqual(assets.map(a=>[a.bucket,a.slot,a.units,a.value]),[['nisa','growth',10000,10800]]);
 assert.deepEqual(dividends.map(d=>[d.fundId,d.amount,d.kind,d.mode,d.decisionMonth]),[['sp500',180,'unknown','receive',null],['563a',90,'unknown','receive',null]]);
 assert.equal(p.bulkPlan({rows,dividends}).dividends.length,0);
});

test('一括: 松井の税引後受渡額と再投資額を区別し、前の版の行に新しい明細を補う',()=>{
 const {rows}=p.parse([mHeader,mline('20261101','購入',20000,10000,20000),mline('20261102','普通分配金',20000,100,0,200,170),mline('20261103','特別分配金',20000,100,0,200,200),mline('20261104','再投資',100,10000,100,120,0)].join('\n'));
 const legacy=rows.map(({payout,...r})=>r);
 const upgraded=p.merge(legacy,rows);
 assert.equal(upgraded.length,4);
 const plan=p.bulkPlan({rows:upgraded});
 assert.deepEqual(plan.dividends.map(d=>[d.amount,d.kind,d.mode,d.grossAmount]),[[170,'ordinary','receive',200],[200,'special','receive',200],[100,'unknown','reinvest',120]]);
 assert.equal(plan.assets[0].units,20100);
 assert.equal(plan.assets[0].bucket,'income');
 const overlap=p.bulkPlan({rows:upgraded,assets:[{fundId:'wcm',broker:'matsui',bucket:'income'}],dividends:[{fundId:'wcm',broker:'matsui',mode:'receive',date:'2026-11-02',amount:170}]});
 assert.equal(overlap.assets.length,0);
 assert.deepEqual(overlap.dividends.map(d=>d.amount),[100]);
 assert.equal(overlap.review.length,3);
});

test('一括: 不足した開始残高・価格なしは登録せず、手入力のNISAと課税口座を混ぜない',()=>{
 const {rows}=p.parse([rHeader,rline('2026/11/01','株式投信解約',s,'10000','4000','4000','-'),rline('2026/11/01','株式投信購入','銘柄Z','-','5000','-','4000','特定')].join('\n'));
 const unresolved=p.bulkPlan({rows});
 assert.equal(unresolved.assets.length,0);
 assert.equal(unresolved.review.length,2);
 const solved=p.bulkPlan({rows,reported:{['fund:'+p.canon('銘柄Z')]:{'2026-11-01':12000}},assets:[{broker:'rakuten',name:'銘柄Z',bucket:'nisa'}]});
 assert.equal(solved.assets[0].value,6000);
 assert.equal(solved.assets[0].bucket,'other');
});

test('価格カタログの正式名・銘柄コードだけを照合し、似た別商品や矛盾するコードを拒否',()=>{
 const extra=[{id:'nav-0331c177',code:'0331C177',label:'ｅＭＡＸＩＳ Ｓｌｉｍ 新興国株式インデックス',unit:10000}];
 assert.equal(p.priceMatch({code:'0331c177',name:'eMAXIS Slim 新興国株式インデックス／再投資型'},extra).id,'nav-0331c177');
 assert.equal(p.priceMatch({name:'eMAXIS Slim 先進国株式インデックス（除く日本）'}).code,'03319172');
 assert.equal(p.priceMatch({name:'eMAXIS Slim 先進国株式（含む日本）'}),null);
 assert.equal(p.priceMatch({code:'03311187',name:'eMAXIS Slim 新興国株式インデックス'},extra),null);
 assert.equal(p.priceMatch({code:'0331C177',name:'違うファンド'},extra),null);
 assert.equal(p.priceMatch({code:'563A',name:'ＧＸ　ＮＡＳ１００　Ｄカバコ'}).unit,1);
});
