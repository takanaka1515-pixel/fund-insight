// Import and value only explicitly supported brokerage records. No file is uploaded.
(function(root){
'use strict';
function grid(text){
 const out=[];let row=[],cell='',quoted=false;
 text=String(text).replace(/^\uFEFF/,'');
 for(let i=0;i<text.length;i++){
  const c=text[i];if(c==='"'&&(quoted||cell==='')){if(quoted&&text[i+1]==='"'){cell+='"';i++;}else quoted=!quoted;}
  else if(!quoted&&(c===','||c==='\n'||c==='\r')){row.push(cell.trim());cell='';if(c!==','){if(c==='\r'&&text[i+1]==='\n')i++;if(row.some(Boolean))out.push(row);row=[];}}
  else cell+=c;
 }
 if(quoted)throw Error('CSVの引用符が閉じていません');row.push(cell.trim());if(row.some(Boolean))out.push(row);return out;
}
const clean=x=>String(x??'').normalize('NFKC').trim();
const canon=x=>clean(x).toLowerCase().replace(/[\s〈〉＜＞<>「」『』・]/g,'');
function num(x){x=clean(x).replace(/[ ,円口株]/g,'').replace(/[−△▲]/g,'-');return /^-?\d+(?:\.\d+)?$/.test(x)&&Number.isFinite(+x)?+x:null;}
function date(x){const m=clean(x).match(/^(20\d{2})[-/]?(\d{1,2})[-/]?(\d{1,2})$/);if(!m)return null;const d=m[1]+'-'+m[2].padStart(2,'0')+'-'+m[3].padStart(2,'0'),t=Date.parse(d);return Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===d?d:null;}
function decode(buf){
 try{return new TextDecoder('utf-8',{fatal:true}).decode(buf);}catch(_){return new TextDecoder('shift_jis',{fatal:true}).decode(buf);}
}
const catalog=[
 ['sp500',10000,/^emaxisslim米国株式\(s&p500\)$/],
 ['allcountry',10000,/^emaxisslim全世界株式\(オールカントリー\)$/],
 ['invesco',10000,/^インベスコ世界厳選株式オープン為替ヘッジなし\(毎月決算型\)$/],
 ['wcm',10000,/^wcm世界成長株厳選ファンド\(予想分配金提示型\)$/],
 ['the5g',10000,/^次世代通信関連世界株式戦略ファンド\(予想分配金提示型\)$/],
 ['bull43',10000,/^楽天日本株4\.3倍ブル$/],
 ['563a',1,/^563a$/]
];
const productName=x=>clean(x).replace(/\s*\/\s*(?:再投資型|受取型)\s*$/,'').replace(/\s*\((?:オルカン|ネクスト・?ジェネレーション|世界のベスト)\)\s*$/,'').trim();
function instrument(name,code){const n=canon(productName(name));return catalog.find(([id,,re])=>id==='563a'?re.test(canon(code))||n==='gxnas100dカバコ':re.test(n));}
function parse(text){
 const rows=grid(text),ri=rows.findIndex(r=>r.includes('取引区分')&&(r.includes('対象証券名')||r.includes('銘柄名')));
 if(ri<0)throw Error('楽天証券の精算履歴か、松井証券の投資信託取引履歴CSVを選んでください');
 const cols=rows[ri],isR=cols.includes('対象証券名'),broker=isR?'rakuten':'matsui',out=[];let ignored=0,invalid=0;
 const required=isR?['約定日','受渡日','口座区分','数量［株/口/額面］','単価［円/％］','受渡金額（受取）','受渡金額（支払）']:['取引成立日','受渡日','口座区分','取引数量','約定単価','取引金額','税込分配金'];
 if(required.some(c=>!cols.includes(c)))throw Error('取引履歴CSVに必要な列がありません');
 for(const r of rows.slice(ri+1)){
  const get=k=>r[cols.indexOf(k)],raw=clean(get('取引区分')),name=productName(get(isR?'対象証券名':'銘柄名')),code=clean(get('銘柄コード・ティッカー'));
  const known=instrument(name,code);
  const map=isR?{'株式投信購入':'buy','株式投信購入(積立)':'buy','株式投信解約':'sell','株式投信売却':'sell','投信分配金':'unknownDist'}:{'購入':'buy','売却':'sell','解約':'sell','再投資':'reinvest','入庫':'transfer','出庫':'transferOut','ポイント注文':'points','特別分配金':'capital','普通分配金':'income'};
  const type=map[raw]||(isR&&known?.[0]==='563a'?({'株式購入':'buy','株式売却':'sell','国内株式配当金':'etfDist'}[raw]):null);
  if(!type||!name||name==='-'){ignored++;continue;}
  const tradeDate=date(get(isR?'約定日':'取引成立日')),settlement=date(get('受渡日')),day=tradeDate||(['capital','income','unknownDist','etfDist'].includes(type)?settlement:null);
  const account=clean(get('口座区分'))||'不明',qty=Math.abs(num(get(isR?'数量［株/口/額面］':'取引数量'))||0);
  const price=num(get(isR?'単価［円/％］':'約定単価'));
  const rawAmount=num(get(isR?(['buy'].includes(type)?'受渡金額（支払）':'受渡金額（受取）'):(type==='capital'||type==='income'?'税込分配金':'取引金額')));
  const cost=rawAmount===null?null:Math.abs(rawAmount)+(type==='buy'&&!isR?Math.abs(num(get('手数料'))||0):0);
  if(!day||(['buy','sell','transfer','transferOut','reinvest','points'].includes(type)&&qty<=0)||(['buy','transfer','reinvest','points','capital'].includes(type)&&!(cost>0))){invalid++;continue;}
  const id=known?.[0]||'fund:'+canon(name);
  const sig=JSON.stringify([broker,account,id,raw,day,settlement,qty,price,cost]);
  const payout=['income','capital','unknownDist','etfDist','reinvest'].includes(type)?{
   settlement, amount:type==='reinvest'?rawAmount:isR?rawAmount:num(get('受渡金額')),
   gross:isR?null:num(get('税込分配金')), nationalTax:isR?null:num(get('所得税')), localTax:isR?null:num(get('地方税')),
   mode:type==='reinvest'?'reinvest':'receive',kind:type==='income'?'ordinary':type==='capital'?'special':'unknown'
  }:null;
  out.push({id,name,broker,account,bucket:account.includes('NISA')?'nisa':'taxable',type,day,settlement,qty,price,cost,unit:known?.[1]||10000,sig,...(code&&code!=='-'?{code}:{}),...(payout?{payout}:{})});
 }
 return {broker,rows:out,ignored,invalid};
}
const positionKey=r=>JSON.stringify([r.broker,r.account,r.id]);
function merge(old,rows){
 const has=new Map(),seen=new Map(),out=old.slice();
 old.forEach((r,i)=>{if(!has.has(r.sig))has.set(r.sig,[]);has.get(r.sig).push(i);});
 for(const r of rows){const n=seen.get(r.sig)||0;seen.set(r.sig,n+1);const ix=has.get(r.sig)?.[n];
  if(ix===undefined)out.push(r);
  else if((r.payout&&!out[ix].payout)||(r.code&&!out[ix].code))out[ix]={...out[ix],...(r.payout?{payout:r.payout}:{}),...(r.code?{code:r.code}:{})};
 }
 return out;
}
function pricesCSV(text,expectedUnit){
 const data=grid(text),idx=data.findIndex(r=>r.some(x=>['日付','基準日','date','年月日'].includes(x))&&r.some(x=>['基準価額','終値','price'].includes(x)));
 if(idx<0)throw Error('「日付,基準価額」または「日付,終値」の2列が必要です。再投資基準価額は使えません');
 const h=data[idx],di=h.findIndex(x=>['日付','基準日','date','年月日'].includes(x)),pi=h.findIndex(x=>['基準価額','終値','price'].includes(x)),m=new Map();
 if((h[pi]==='終値'&&expectedUnit!==1)||(h[pi]==='基準価額'&&expectedUnit===1))throw Error('投信の基準価額とETFの終値を混同できません');
 for(const row of data.slice(idx+1)){
  const d=date(row[di]),p=num(row[pi]);if(!d||!(p>0&&p<1e8))throw Error('日付または価格が正しくない行があります');
  if(m.has(d)&&m.get(d)!==p)throw Error('同じ日付に異なる価格があります');m.set(d,p);
 }
 if(!m.size)throw Error('価格明細がありません');return Object.fromEntries(m);
}
const priority={etfDist:0,capital:0,unknownDist:0,income:0,transfer:1,buy:1,reinvest:1,points:1,sell:2,transferOut:2};
function derive(rows,reported={}){
 if(!rows.length)return {points:[],positions:[],warnings:[]};
 const buckets=new Map(),quotes=Object.create(null),days=new Set(),tx=new Map(),warnings=new Set(),lastTrade={};
 for(const r of rows){
  if(!lastTrade[r.id]||r.day>lastTrade[r.id])lastTrade[r.id]=r.day;
  days.add(r.day);if(!tx.has(r.day))tx.set(r.day,[]);tx.get(r.day).push(r);
  // Only classified trade prices, never distribution rates or transfer book prices.
  if(['buy','sell','reinvest'].includes(r.type)&&r.price>0){
   const q=(quotes[r.id]??={});q[r.day]=q[r.day]===undefined||q[r.day]===r.price?r.price:null;
  }
 }
 for(const id of new Set(rows.map(r=>r.id))){
  const series=(quotes[id]??={});
  for(const [d,p] of Object.entries(reported[id]||{}))if(date(d)===d&&Number(p)>0&&Number(p)<1e8){series[d]=Number(p);days.add(d);}
 }
 const points=[];
 for(const d of [...days].sort()){
  const today=(tx.get(d)||[]).sort((a,b)=>priority[a.type]-priority[b.type]);
  const activity=new Map();
  for(const r of today){const k=positionKey(r),v=(activity.get(k)||0);activity.set(k,v|(['sell','transferOut'].includes(r.type)?2:['buy','reinvest','points','transfer'].includes(r.type)?1:0));}
  for(const r of today){
   const k=positionKey(r),b=buckets.get(k)||{qty:0,cost:0,gap:false,hasInflow:false,...{id:r.id,name:r.name,code:r.code,unit:r.unit,broker:r.broker,account:r.account}};buckets.set(k,b);
   if(!b.code&&r.code)b.code=r.code;
   if(activity.get(k)===3)warnings.add('同日中に買付と売却がある口座は、買付→売却の順で概算しています');
   if(['buy','reinvest','transfer','points'].includes(r.type)){
    b.qty+=r.qty;b.cost+=r.cost;b.hasInflow=true;
    if(r.type==='transfer')warnings.add('入庫はCSVの取引金額を取得額としました。移管元も表示する場合は出庫・残高をご確認ください');
    if(r.type==='points')warnings.add('ポイント注文はCSVの取引金額を取得額に含めています');
   }else if(r.type==='sell'||r.type==='transferOut'){
    if(r.qty>b.qty+1e-7){b.gap=true;warnings.add('売却・出庫数量が履歴の保有数量を超えました。開始残高や不足期間を確認してください');}
    b.cost=b.qty>0?b.cost*Math.max(0,1-r.qty/b.qty):0;b.qty=Math.max(0,b.qty-r.qty);
   }else if(r.type==='capital'){
    if(b.qty>0){if(r.cost>b.cost){b.gap=true;warnings.add('元本払戻金が取得額を超えています。開始残高を確認してください');}else b.cost-=r.cost;}
    else {b.gap=true;warnings.add('元本払戻金に対応する保有が履歴にありません');}
   }else if(r.type==='unknownDist'){
    warnings.add('楽天CSVの分配金は普通・特別の区別がないため、取得額から控除していません');
   }
  }
  if(!buckets.size)continue;
  let cost=0,value=0,gap=false;const missingByProduct=new Map();
  for(const b of buckets.values()){
   if(b.gap)gap=true;cost+=b.cost;if(b.qty<=0)continue;
   const p=quotes[b.id]?.[d];if(!(p>0))missingByProduct.set(b.id,b.name);else value+=Math.round(b.qty*p/b.unit);
  }
  // Do not carry forward a price or show a partial valuation as the total.
  const missing=missingByProduct.size;
  points.push({date:d,cost:gap?null:Math.round(cost),value:missing||gap?null:value,pnl:missing||gap?null:Math.round(value-cost),missing,missingNames:[...missingByProduct.values()],gap});
 }
 const positions=[...buckets.values()].map(b=>{
  const latest=Object.entries(quotes[b.id]||{}).filter(([d,p])=>p>0&&d>=lastTrade[b.id]).sort((a,c)=>c[0].localeCompare(a[0]))[0];
  return {...b,lastPrice:latest?.[1]??null,priceDate:latest?.[0]??null};
 });
 return {points,positions,warnings:[...warnings]};
}
// Preserve existing imported IDs, so adding a public price source never duplicates history.
function navId(product){return /^先進国好配当株式ファンド\(3[ヵカか]月決算型\)$/.test(canon(product.name))?'divdevelop':product.id;}
// Display dates are settlement dates, not inferred fund decision dates.
const csvFundId=r=>{const id=navId(r);return id.startsWith('fund:')?'csv-'+[...id.slice(5)].map(c=>c.codePointAt(0).toString(16)).join('-'):id;};
const catalogName=name=>canon(productName(name).replace(/\s*\(愛称[：:].*?\)\s*$/u,''));
const fixedRoutes=[
 {id:'sp500',code:'03311187',label:'eMAXIS Slim 米国株式（S&P500）',unit:10000},
 {id:'allcountry',code:'0331418A',label:'eMAXIS Slim 全世界株式（オール・カントリー）',unit:10000},
 {id:'563a',code:'563A',label:'グローバルX NASDAQ100・デイリー・カバード・コール ETF',unit:1},
 {id:'nav-03319172',code:'03319172',label:'eMAXIS Slim 先進国株式インデックス（除く日本）',unit:10000}
];
function priceMatch(product, extra=[]){
 const list=[...new Map([...fixedRoutes,...extra].map(r=>[r.id,r])).values()];
 const inputCode=clean(product.code).toUpperCase(),inputName=catalogName(product.name);
 const matchCode=inputCode?list.find(r=>r.code===inputCode):null;
 const names=inputName?list.filter(r=>catalogName(r.label)===inputName):[];
 const exact=names.length===1?names[0]:null;
 // A code and a differently identified name must never bind automatically.
 if(matchCode){
  if(exact&&exact.id!==matchCode.id)return null;
  if(inputName&&!exact&&!(matchCode.id==='563a'&&inputName==='gxnas100dカバコ')&&product.id!==matchCode.id)return null;
  return matchCode;
 }
 if(inputCode&&(/^[0-9][0-9A-Z]{7}$/.test(inputCode)||/^JP[0-9A-Z]{10}$/.test(inputCode))&&exact)return null;
 return exact;
}
const incomeIds=new Set(['invesco','wcm','the5g','563a','divdevelop']);
const nisaSlot=a=>a.includes('成長')?'growth':a.includes('つみたて')||a.includes('積立')?'tsumitate':'unspecified';
const defaultBucket=r=>incomeIds.has(navId(r))?'income':'other';
function bulkPlan({rows,affected=rows,reported={},assets=[],dividends=[],classification={}}){
 const keys=new Set(affected.map(positionKey)), scoped=rows.filter(r=>keys.has(positionKey(r)));
 const {positions}=derive(scoped,reported);
 const result={assets:[],closed:[],dividends:[],review:[]};
 const bucket=r=>r.account.includes('NISA')?'nisa':classification[r.id]||defaultBucket(r);
 const same=(record,r)=>record.broker===r.broker&&
  (record.fundId===csvFundId(r)||instrument(record.name)?.[0]===r.id||
   (!!record.name&&canon(record.name)===canon(r.name)));
 for(const b of positions){
  const key=positionKey(b),cat=bucket(b),slot=cat==='nisa'?nisaSlot(b.account):'unspecified';
  const conflict=assets.some(a=>!a.csvPositionKey&&same(a,b)&&
   (cat==='nisa'?a.bucket==='nisa'&&(slot==='unspecified'||!a.slot||a.slot==='unspecified'||a.slot===slot):a.bucket!=='nisa'));
  if(b.gap||(!b.hasInflow&&b.qty<=0)){if(b.gap)result.review.push({type:'home',row:b,reason:'開始残高・取引履歴を確認'});continue;}
  if(conflict){result.review.push({type:'home',row:b,reason:'既存の保有明細と重複の可能性。既存明細を優先'});continue;}
  if(b.qty<=1e-7){if(assets.some(a=>a.csvPositionKey===key))result.closed.push(key);continue;}
  if(!b.priceDate){result.review.push({type:'home',row:b,reason:'取引日以降の価格が未確認'});continue;}
  result.assets.push({csvPositionKey:key,fundId:csvFundId(b),name:b.name,marketCode:b.code||null,broker:b.broker,bucket:cat,slot,units:b.qty,cost:Math.round(b.cost),value:Math.round(b.qty*b.lastPrice/b.unit),autoPrice:true,updated:b.priceDate,priceDate:b.priceDate,priceSource:'CSV保有口数 × 確認済み価格'});
 }
 const existing=new Set(dividends.map(d=>d.csvPayoutKey).filter(Boolean)), counts=new Map();
 for(const r of scoped){
  if(!['income','capital','unknownDist','etfDist','reinvest'].includes(r.type))continue;
  const ordinal=(counts.get(r.sig)||0)+1;counts.set(r.sig,ordinal);
  const key=JSON.stringify([r.sig,ordinal]),p=r.payout;
  if(existing.has(key))continue;
  if(!p||!p.settlement||!Number.isFinite(p.amount)||p.amount<0){
   result.review.push({type:'dividends',row:r,reason:'CSVの受渡日または金額が未確認'});continue;
  }
  if(dividends.some(d=>!d.csvPayoutKey&&same(d,r)&&d.mode===p.mode&&
   (d.date.slice(0,7)===p.settlement.slice(0,7)||(d.amount===p.amount&&Math.abs(Date.parse(d.date)-Date.parse(p.settlement))<=10*86400000)))){
   result.review.push({type:'dividends',row:r,reason:'既存の分配金記録と重複の可能性。既存記録を優先'});continue;
  }
  result.dividends.push({csvPayoutKey:key,fundId:csvFundId(r),name:r.name,broker:r.broker,bucket:bucket(r),date:p.settlement,amount:p.amount,mode:p.mode,kind:p.kind,sourceType:'csv-settlement',decisionMonth:null,grossAmount:p.gross,nationalTax:p.nationalTax,localTax:p.localTax});
 }
 return result;
}
const api={priceMatch,bulkPlan,defaultBucket,csvFundId,navId,parse,decode,positionKey,merge,pricesCSV,derive,instrument,canon,date};
if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.FundPerformance=api;
})(globalThis);
