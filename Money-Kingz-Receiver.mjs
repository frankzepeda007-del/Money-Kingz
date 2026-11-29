import { createServer } from 'node:http';
import { join } from 'node:path';
import { readFileSync, appendFileSync } from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';

const port = Number(process.env.PORT || process.env.MONEY_KINGZ_PORT || 8765);
const host = process.env.PORT ? '0.0.0.0' : '127.0.0.1';
const testerPassword = process.env.MONEY_KINGZ_TEST_PASSWORD || '';
const proxyKey = process.env.MONEY_KINGZ_PROXY_KEY || '';
const chart = process.env.MONEY_KINGZ_SYMBOL || 'COINBASE:BTCUSD';
const page = readFileSync(new URL('./Money-Kingz.html', import.meta.url));
const dataDir = process.env.MONEY_KINGZ_DATA_DIR;
const journal = dataDir ? join(dataDir, 'money-kingz-alerts.ndjson') : new URL('./money-kingz-alerts.ndjson', import.meta.url);
const chartJournal = dataDir ? join(dataDir, "money-kingz-chart.ndjson") : new URL("./money-kingz-chart.ndjson", import.meta.url);
let bars = [];
try {
  bars = readFileSync(chartJournal, "utf8").trim().split("\n").filter(Boolean).slice(-500).map(JSON.parse);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
let records = [];
try {
  records = readFileSync(journal, 'utf8').trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line)).slice(-100).reverse();
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

function reply(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(body));
}
function authorized(request) {
  const supplied = Buffer.from(request.headers['x-money-kingz-proxy-key'] || '');
  const expected = Buffer.from(proxyKey);
  return expected.length >= 32 && supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
function valid(alert) {
  if (alert?.schema !== 'money-kingz/v1' || alert.symbol !== chart || alert.timeframe !== '15' ||
      !Number.isFinite(alert.price) || alert.price <= 0 || !Number.isSafeInteger(alert.barClose) ||
      alert.barClose <= 0 || alert.barClose > Date.now() + 60_000) return false;
  return alert.event === 'exit' ? ['long', 'short'].includes(alert.direction) :
    ['entry', 'retest'].includes(alert.event) && ['bullish', 'bearish'].includes(alert.direction);
}

createServer(async (request, response) => {
  const { pathname } = new URL(request.url, 'http://localhost');
  if (request.method === 'GET' && pathname === '/healthz') {
    reply(response, 200, {ready:true});
    return;
  }
  if (request.method === 'GET' && ['/', '/api/alerts', '/api/chart'].includes(pathname)) {
    const expected = Buffer.from('Basic ' + Buffer.from('tester:' + testerPassword).toString('base64'));
    const supplied = Buffer.from(request.headers.authorization || '');
    if (testerPassword.length < 12 || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      response.setHeader('WWW-Authenticate', 'Basic realm="Money Kingz"');
      reply(response, 401, {error:'Tester sign-in required'});
      return;
    }
  }
  if (request.method === 'GET' && pathname === '/') {
    response.writeHead(200, {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
    response.end(page);
    return;
  }
  if (request.method === "GET" && pathname === "/api/chart") {
    reply(response, 200, bars.slice().sort((a,b)=>a.barClose-b.barClose));
    return;
  }
  if (request.method === 'GET' && pathname === '/api/alerts') {
    reply(response, 200, records);
    return;
  }
  if (request.method !== 'POST' || pathname !== '/api/tradingview') {
    reply(response, 404, {error:'Not found'});
    return;
  }
  if (!authorized(request)) {
    reply(response, 401, {error:'Receiver authorization required'});
    return;
  }
  let body = '';
  let alert;
  try {
    for await (const chunk of request) {
      body += chunk.toString('utf8');
      if (Buffer.byteLength(body) > 4096) {
        reply(response, 413, {error:'Payload too large'});
        return;
      }
    }
    alert = JSON.parse(body);
  } catch {
    reply(response, 400, {error:'Expected valid alert JSON'});
    return;
  }
  if (alert?.schema === 'money-kingz/bar-v1') {
    const {symbol,timeframe,barClose,ohlc,levels,flags,events,rgb,mark,side} = alert;
    const array = (values, size, validValue) => Array.isArray(values) && values.length === size && values.every(validValue);
    if (symbol !== chart || timeframe !== '15' || !Number.isSafeInteger(barClose) ||
        barClose <= 0 || barClose % 900000 || barClose > Date.now() + 60000 ||
        !array(ohlc,4,v=>Number.isFinite(v)&&v>0&&v<1e9) ||
        ohlc[1]<Math.max(ohlc[0],ohlc[3]) || ohlc[2]>Math.min(ohlc[0],ohlc[3]) ||
        !array(levels,13,v=>v===null||(Number.isFinite(v)&&Math.abs(v)<1e9)) ||
        !array(flags,6,v=>[-1,0,1].includes(v)) || !array(events,4,v=>typeof v==='boolean') ||
        !(rgb===null||array(rgb,3,v=>Number.isInteger(v)&&v>=0&&v<=255)) ||
        !['','bull','bear','strong-bull','strong-bear'].includes(mark) ||
        !['','bullish','bearish'].includes(side)) {
      reply(response,422,{error:'Invalid 15-minute chart snapshot'});return;
    }
    if (!bars.some(bar=>bar.barClose===barClose&&bar.symbol===symbol)) {
      const bar={symbol,timeframe,barClose,ohlc,levels,flags,events,rgb,mark,side};
      try { appendFileSync(chartJournal,JSON.stringify(bar)+'\n'); }
      catch { reply(response,503,{error:'Could not store snapshot'});return; }
      bars=[...bars,bar].slice(-500);
    }
    reply(response,200,{received:true});return;
  }
  if (!valid(alert)) {
    reply(response, 422, {error:'Expected a supported 15-minute signal for the configured symbol'});
    return;
  }
  const {schema,symbol,timeframe,barClose,event,direction,price} = alert;
  const id = createHash('sha256').update(JSON.stringify([symbol,timeframe,barClose,event,direction])).digest('hex');
  if (!records.some(record => record.id === id)) {
    const record = {id, alert:{schema,symbol,timeframe,barClose,event,direction,price}};
    try {
      appendFileSync(journal, JSON.stringify(record) + '\n');
    } catch {
      reply(response, 503, {error:'Could not store alert'});
      return;
    }
    records = [record, ...records].slice(0,100);
  }
  reply(response, 200, {received:true, id});
}).listen(port, host, () => {
  console.log('Money Kingz at http://127.0.0.1:' + port + ' watching ' + chart + ' on the 15-minute chart.');
});
