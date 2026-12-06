require("dotenv").config();
const express = require("express");
const helmet = require("helmet");
const path = require("path");
const crypto = require("crypto");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const bcrypt = require("bcryptjs");
const { query, initDb, transaction } = require("./db");
const { normalizeEvidence,insertEvidence,createEarlyCollector } = require("./early-projects");
const { createDirectorySync,directoryMatches,coverageSummary,SOURCES:directorySources } = require("./organization-directory");
const {opportunityOptions,opportunityOrder,SALES_WINDOW_SQL}=require("./project-search-options");
const { profiles, scoreProject } = require("./scoring");
const {recordAudit,auditView,summarize:summarizeArchhubProbe}=require("./archhub-audit");
const { permitDate, permitLifecycle } = require("./archhub");
const { createAutoIngest } = require("./auto-ingest");
const {REGION_STATS_SQL,nationalCoverage}=require("./national-coverage");
const {createEnvironmentCollector}=require("./environment-review");
const {createNationalReviewCollector,STREAMS:reviewStreams}=require("./national-review");
const {createReviewExtractor}=require("./review-extraction");
const {createSeoulCollector}=require("./seoul-review");
const { meta:regionCatalogMeta,provinces,regionAliases,installRegionCatalog } = require("./region-catalog");

const {createAwardCollector,awardKey}=require("./awards");
const {createHubCollector,config:hubConstructionConfig,status:hubConstructionStatus}=require("./hub-construction");
const {registerAwardRoutes}=require("./award-routes");
const {registerDataReadinessRoute}=require("./data-readiness");
const {registerSourceRecordRoute}=require("./source-record");
const {registerRecommendationRoutes}=require("./recommendations");
const {searchScope,relatedProjects,unificationSummary}=require("./unified-projects");

const app = express();
// Render terminates HTTPS at its proxy; trust the proxy so secure session cookies are issued.
app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: false }));
app.use(session({
  store: new PgSession({ conString: process.env.DATABASE_URL, createTableIfMissing: true, tableName: 'user_sessions' }),
  secret: process.env.SESSION_SECRET || 'development-only-change-this-secret',
  resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: 8 * 60 * 60 * 1000 }
}));
app.use(express.static(path.join(__dirname, "..", "public")));

const STAGES = ["REVIEW", "PERMIT", "STARTED", "COMPLETED", "BID", "UNKNOWN"];
const stageNames = { REVIEW:"심의·환경평가", PERMIT: "인허가", STARTED: "착공", COMPLETED: "준공", BID: "입찰", UNKNOWN: "확인 필요" };

function requireAdmin(req, res, next) {
  const token = req.headers["x-ingest-token"];
  const expected = process.env.ADMIN_INGEST_TOKEN;
  if (!expected || !token || !safeEqual(token, expected)) return res.status(401).json({ error: "인증되지 않았습니다." });
  next();
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function normalizeDate(v) { return v ? String(v).slice(0, 10) : null; }
function normalizeG2bDate(v) {
  if (!v) return null;
  const s = String(v).replace(/\D/g, "");
  if (s.length < 8) return null;
  return `${s.slice(0,4)}-${s.slice(4,6)}-${s.slice(6,8)}`;
}
function firstValue(obj, keys) {
  for (const k of keys) {
    const v = obj?.[k];
    if (v !== undefined && v !== null && String(v).trim() !== "") return String(v).trim();
  }
  return null;
}
function classifyBid(title) {
  const t = String(title || "").toLowerCase();
  if (/자동제어|빌딩자동제어|건물자동제어|bms|스마트빌딩/.test(t)) return "자동제어·스마트빌딩";
  if (/소방|전기공사|전기설비|통신공사|정보통신/.test(t)) return "전기·통신·소방";
  if (/공조|냉난방|기계설비|환기|에어컨|hvac/.test(t)) return "조명·공조·HVAC";
  if (/조명|led|등기구/.test(t)) return "조명·공조·HVAC";
  if (/건축자재|창호|도어|배관|밸브|펌프|승강기/.test(t)) return "건축자재·설비";
  return "건설공사";
}
function parseG2bItems(payload) {
  const body = payload?.response || payload?.Response || payload?.data?.response || payload?.data?.Response || payload;
  const header = body?.header || body?.Header;
  const resultCode = String(header?.resultCode ?? header?.RESULTCODE ?? "00");
  const resultMsg = String(header?.resultMsg ?? header?.RESULTMSG ?? "");
  if (resultCode !== "00" && resultCode !== "0") {
    throw new Error(`나라장터 API 오류(${resultCode}): ${resultMsg || "응답 오류"}`);
  }
  const raw = body?.body || body?.Body || payload?.body || payload?.Body || {};
  const candidates = [
    raw?.items?.item, raw?.items?.Item, raw?.items,
    raw?.Items?.item, raw?.Items?.Item, raw?.Items,
    body?.items?.item, body?.items?.Item, body?.items,
    payload?.items?.item, payload?.items?.Item, payload?.items
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;
    if (candidate && typeof candidate === "object") {
      if (Array.isArray(candidate.item)) return candidate.item;
      if (Array.isArray(candidate.Item)) return candidate.Item;
      if (candidate.item && typeof candidate.item === "object") return [candidate.item];
      if (candidate.Item && typeof candidate.Item === "object") return [candidate.Item];
    }
  }
  return [];
}
function getG2bResponseDiagnostics(payload) {
  const root = payload?.response || payload?.Response || payload?.data?.response || payload?.data?.Response || payload;
  const body = root?.body || root?.Body || payload?.body || payload?.Body || {};
  const header = root?.header || root?.Header || {};
  const responseError =
    root?.["nkoneps.com.response.ResponseError"] ??
    root?.["ResponseError"] ??
    payload?.["nkoneps.com.response.ResponseError"] ??
    payload?.["ResponseError"] ??
    null;
  const errorText = responseError == null
    ? null
    : (typeof responseError === "string" ? responseError : JSON.stringify(responseError)).slice(0, 1200);
  return {
    resultCode: header?.resultCode ?? header?.RESULTCODE ?? null,
    resultMsg: header?.resultMsg ?? header?.RESULTMSG ?? null,
    totalCount: body?.totalCount ?? body?.TotalCount ?? body?.total_count ?? null,
    responseError: errorText,
    rootKeys: Object.keys(root || {}).slice(0, 20),
    bodyKeys: Object.keys(body || {}).slice(0, 20)
  };
}


async function loadUser(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: "로그인이 필요합니다.", code: "LOGIN_REQUIRED" });
  try {
    const r = await query("SELECT id,email,company_name,contact_name,role,status FROM users WHERE id=$1", [req.session.userId]);
    if (!r.rowCount) { req.session.destroy(()=>{}); return res.status(401).json({ error: "계정을 찾을 수 없습니다." }); }
    if (r.rows[0].status !== 'approved') return res.status(403).json({ error: "관리자 승인 대기 중인 계정입니다.", code: "PENDING_APPROVAL" });
    req.user = r.rows[0]; next();
  } catch (e) { next(e); }
}
function requireAdminRole(req,res,next) { if (req.user?.role !== 'admin') return res.status(403).json({error:'관리자 권한이 필요합니다.'}); next(); }

app.get("/api/me", loadUser, (req,res)=>res.json({user:req.user}));
app.post('/api/register', async (req,res)=>{
  try {
    const email=String(req.body.email||'').trim().toLowerCase();
    const password=String(req.body.password||'');
    const company=String(req.body.companyName||'').trim().slice(0,160);
    const contact=String(req.body.contactName||'').trim().slice(0,80);
    if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({error:'올바른 이메일을 입력해 주세요.'});
    if (password.length < 10) return res.status(400).json({error:'비밀번호는 10자 이상으로 설정해 주세요.'});
    if (!company || !contact) return res.status(400).json({error:'회사명과 담당자명을 입력해 주세요.'});
    const hash=await bcrypt.hash(password,12);
    await query("INSERT INTO users(email,password_hash,company_name,contact_name,role,status) VALUES($1,$2,$3,$4,'user','pending')",[email,hash,company,contact]);
    res.status(201).json({ok:true,message:'회원가입이 완료되었습니다. 관리자 승인 후 로그인할 수 있습니다.'});
  } catch(e) { if(e.code==='23505') return res.status(409).json({error:'이미 가입된 이메일입니다.'}); res.status(500).json({error:'회원가입 중 오류가 발생했습니다.'}); }
});
app.post('/api/login', async (req,res)=>{
  try {
    const email=String(req.body.email||'').trim().toLowerCase(), password=String(req.body.password||'');
    const r=await query('SELECT * FROM users WHERE email=$1',[email]);
    if(!r.rowCount || !(await bcrypt.compare(password,r.rows[0].password_hash))) return res.status(401).json({error:'이메일 또는 비밀번호를 확인해 주세요.'});
    const user=r.rows[0];
    if(user.status!=='approved') return res.status(403).json({error:'가입 승인 대기 중입니다. 관리자 승인 후 이용할 수 있습니다.'});
    // Regenerate the session at login and wait until PostgreSQL confirms persistence.
    req.session.regenerate((regenerateError) => {
      if (regenerateError) return res.status(500).json({error:'로그인 세션을 생성하지 못했습니다.'});
      req.session.userId = user.id;
      req.session.save((saveError) => {
        if (saveError) return res.status(500).json({error:'로그인 세션을 저장하지 못했습니다.'});
        res.json({ok:true,user:{email:user.email,role:user.role,contactName:user.contact_name}});
      });
    });
  } catch(e){res.status(500).json({error:'로그인 처리 중 오류가 발생했습니다.'});}
});
app.post('/api/logout',(req,res)=>req.session.destroy(()=>{res.clearCookie('connect.sid');res.json({ok:true});}));
app.get('/api/admin/users',loadUser,requireAdminRole,async(req,res)=>{const r=await query("SELECT id,email,company_name,contact_name,role,status,created_at FROM users ORDER BY created_at DESC");res.json({rows:r.rows});});
app.post('/api/admin/users/:id/approve',loadUser,requireAdminRole,async(req,res)=>{const r=await query("UPDATE users SET status='approved',approved_at=NOW() WHERE id=$1 AND role<>'admin' RETURNING id",[req.params.id]);if(!r.rowCount)return res.status(404).json({error:'회원을 찾을 수 없습니다.'});res.json({ok:true});});
app.post('/api/admin/users/:id/reject',loadUser,requireAdminRole,async(req,res)=>{const r=await query("DELETE FROM users WHERE id=$1 AND role<>'admin' RETURNING id",[req.params.id]);if(!r.rowCount)return res.status(404).json({error:'회원을 찾을 수 없습니다.'});res.json({ok:true});});
app.use('/api', (req,res,next)=>{ if(['/api/health','/api/login','/api/register','/api/me','/api/logout','/api/ingest/projects','/api/admin/ingest-logs','/api/admin/demo-seed'].includes(req.path)) return next(); loadUser(req,res,next); });

app.get("/api/health", async (req, res) => {
  try { await query("SELECT 1"); res.json({ ok: true, app: "BUILD SIGNAL", database: "connected" }); }
  catch (e) { res.status(503).json({ ok: false, error: e.message }); }
});

// 7일 전체 수집은 Render HTTP 응답 제한을 피하도록 백그라운드에서 진행합니다.
// 수동 작업 상태는 프로세스 메모리, 자동 작업의 실행권/진행 위치는 DB에 저장합니다.
let g2bJob = null;
const g2bFormatKst = d => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(d);
  const v = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${v.year}${v.month}${v.day}${v.hour}${v.minute}`;
};
const g2bPause = ms => new Promise(resolve => setTimeout(resolve, ms));
// 나라장터 입찰공고 오퍼레이션. works(공사)는 활용 확인된 엔드포인트입니다.
// services(용역·설계 공모 포함)는 같은 서비스의 명명 규칙을 따른 값이므로, 활용신청 후 실제 응답으로 1회 검증해야 합니다.
const G2B_BID_ENDPOINTS = {
  works: 'https://apis.data.go.kr/1230000/ad/BidPublicInfoService02/getBidPblancListInfoCnstwk02',
  services: 'https://apis.data.go.kr/1230000/ad/BidPublicInfoService02/getBidPblancListInfoServc02'
};
async function g2bFetchPage(start, end, page, operation = 'works') {
  const endpoint = G2B_BID_ENDPOINTS[operation];
  if (!endpoint) throw new Error(`지원하지 않는 나라장터 입찰 오퍼레이션: ${operation}`);
  const params = new URLSearchParams({
    serviceKey: process.env.G2B_SERVICE_KEY,
    pageNo: String(page), numOfRows: '100', inqryDiv: '1',
    inqryBgnDt: g2bFormatKst(start), inqryEndDt: g2bFormatKst(end), type: 'json'
  });
  const response = await fetch(`${endpoint}?${params}`, {
    headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000)
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`나라장터 HTTP ${response.status}: ${raw.replace(/<[^>]*>/g, ' ').slice(0, 180)}`);
  let payload;
  try { payload = JSON.parse(raw); } catch { throw new Error('나라장터 JSON 응답을 읽지 못했습니다.'); }
  const diagnostic = getG2bResponseDiagnostics(payload);
  if (diagnostic.responseError) throw new Error(`나라장터 API 오류: ${diagnostic.responseError}`);
  const items = parseG2bItems(payload);
  const total = Number(diagnostic.totalCount);
  if (Number.isFinite(total) && total > 0 && items.length === 0) throw new Error(`공고 ${total}건의 항목 구조를 읽지 못했습니다.`);
  return { items, total: Number.isFinite(total) ? total : null };
}

const PROJECT_TRADES = [
  ['소방', /(?:소방(?:시설)?(?:전기|기계)?공사|소방공사)$/],
  ['통신', /(?:정보통신공사|통신공사)$/],
  ['전기', /(?:전기(?:설비)?공사)$/],
  ['기계설비', /(?:기계설비공사|기계공사|설비공사)$/],
  ['건축', /(?:건축공사|건설공사|토목공사)$/]
];
function projectGroupIdentity(p) {
  if (p.source !== 'g2b_bid' || !p.name || !p.owner || !p.address || !p.region) return null;
  let title = String(p.name).normalize('NFKC').replace(/\s+/g,' ').trim();
  let trade = null;
  // 오직 말미에 명시된 공종만 제거합니다. 불확실한 이름은 개별 프로젝트로 유지합니다.
  for (const [label, re] of PROJECT_TRADES) {
    const match = re.exec(title);
    if (match) {
      trade=label;
      title=title.slice(0,match.index).replace(/[\s()\[\]·,/-]+$/g,'').trim();
      break;
    }
  }
  if (!trade || title.length < 8) return null;
  const owner=String(p.owner).normalize('NFKC').replace(/\s+/g,'').trim();
  const location=String(p.address).normalize('NFKC').replace(/\s+/g,'').trim();
  const region=String(p.region).normalize('NFKC').trim();
  if (!owner || !location || location.length < 3) return null;
  const key=crypto.createHash('sha256').update([title.replace(/\s+/g,''),owner,region,location].join('|')).digest('hex');
  return {key,title,owner:p.owner,region:p.region,location:p.address,trade};
}
async function linkProjectGroup(p) {
  const identity=projectGroupIdentity(p);
  if (!identity) return null;
  const r=await query(`INSERT INTO project_groups(group_key,title,owner,region,location)
    VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(group_key) DO UPDATE SET updated_at=NOW()
    RETURNING id`,[identity.key,identity.title,identity.owner,identity.region,identity.location]);
  await query('UPDATE projects SET project_group_id=$1 WHERE id=$2 AND project_group_id IS DISTINCT FROM $1',[r.rows[0].id,p.id]);
  return r.rows[0].id;
}

async function g2bRunJob(job) {
  try {
    // 성공 확인된 1시간 조회 범위로 고정. 마지막 1시간은 분 경계에서 겹치지 않도록 처리.
    const end = new Date(job.endedAt);
    const beginning = job.beginningAt ? new Date(job.beginningAt) : new Date(end.getTime() - 7 * 24 * 60 * 60 * 1000);
    const windowMs = 60 * 60 * 1000;
    job.totalWindows = Math.ceil((end - beginning) / windowMs);
    for (let i = 0; i < job.totalWindows; i++) {
      const from = new Date(beginning.getTime() + i * windowMs);
      const to = new Date(Math.min(from.getTime() + windowMs - 60000, end.getTime()));
      try {
        // 공사(works) 실패는 구간을 확정하지 않습니다. 용역(services) 실패는 공사 수집을 막지 않고 경고로만 남깁니다.
        for (const operation of (job.operations || ['works', 'services'])) {
        try {
        let page = 1;
        while (true) {
          // 과도한 페이지 반복을 방지하고, 누락 가능성은 오류로 보고합니다.
          if (page > 100) throw new Error('한 시간 구간에서 100페이지를 초과했습니다.');
          let result;
          for (let attempt = 0; attempt < 3; attempt++) {
            if(job.beforePage)await job.beforePage();
            try { result = await g2bFetchPage(from, to, page, operation); break; }
            catch (e) { if (attempt === 2) throw e; await g2bPause(1500 * (attempt + 1)); }
          }
          const { items, total } = result;
          job.received += items.length;
          let inserted = 0, updated = 0, skipped = 0;
    for (const item of items) {
      const bidNo = firstValue(item, ["bidNtceNo","BIDNTCENO"]);
      const bidOrd = firstValue(item, ["bidNtceOrd","BIDNTCEORD"]) || "00";
      const title = firstValue(item, ["bidNtceNm","BIDNTCENM","bidNtceNmPrt"]) ;
      if (!bidNo || !title) { skipped++; continue; }
      const externalId = `${bidNo}-${bidOrd}`;
      const agency = firstValue(item, ["ntceInsttNm","NTCEINSTTNM","dminsttNm","DMINSTTNM"]);
      const demandAgency = firstValue(item, ["dminsttNm","DMINSTTNM"]);
      const location = firstValue(item, ["cnstrtsiteRgnNm","CNSTRTSITERGNM","prtcptLmtRgnNm","PRTCPTLMTRGNM"]);
      const noticeDate = normalizeG2bDate(firstValue(item, ["bidNtceDt","BIDNTCEDT","rgstDt","RGSTDT"]));
      const closeDate = normalizeG2bDate(firstValue(item, ["bidClseDt","BIDCLSEDT"]));
      const sourceUrl = firstValue(item, ["bidNtceDtlUrl","BIDNTCEDTLURL","ntceDtlUrl","NTCEDTLURL"]);
      const estimated = firstValue(item, ["presmptPrce","PRESMPTPRCE","asignBdgtAmt","ASIGNBDGTAMT"]);
      const region = location ? location.split(/\s+/)[0] : null;
      const district = location && location.split(/\s+/).length > 1 ? location.split(/\s+/).slice(1).join(" ") : null;
      const vals = ["g2b_bid", externalId, title, location, region, district, classifyBid(title), "BID",
        noticeDate, null, closeDate, null, null, null, estimated ? Number(estimated.replace(/,/g,"")) || null : null,
        demandAgency || agency, null, null, null, sourceUrl, noticeDate];
      const r = await query(`INSERT INTO projects(source,external_id,name,address,region,district,building_type,stage,permit_date,start_date,completion_date,floors_above,floors_below,area_sqm,estimated_cost,owner,designer,supervisor,contractor,source_url,source_updated_at)
        VALUES(${vals.map((_,i)=>`$${i+1}`).join(",")})
        ON CONFLICT(source,external_id) DO UPDATE SET name=EXCLUDED.name,address=EXCLUDED.address,region=EXCLUDED.region,district=EXCLUDED.district,building_type=EXCLUDED.building_type,stage='BID',completion_date=EXCLUDED.completion_date,estimated_cost=EXCLUDED.estimated_cost,owner=EXCLUDED.owner,source_url=EXCLUDED.source_url,source_updated_at=EXCLUDED.source_updated_at,updated_at=NOW()
        RETURNING (xmax = 0) AS inserted`, vals);
      // 원본 공고는 보존하고, 근거가 충분한 경우에만 상위 프로젝트에 연결합니다.
      try {
        const pr=await query("SELECT id,source,name,owner,address,region FROM projects WHERE source=$1 AND external_id=$2",['g2b_bid',externalId]);
        if (pr.rows[0]) await linkProjectGroup(pr.rows[0]);
      } catch(groupError) { console.warn('Project group linking skipped:',groupError.message); }
      // 나라장터가 공개한 발주기관 연락처만 저장합니다. 미확인 설계/감리/시공 담당자는 생성하지 않습니다.
      const agencyName = demandAgency || agency;
      if (agencyName) {
        const person = firstValue(item, ['ntceInsttOfclNm','ntceInsttOfclName','dminsttOfclNm']);
        const phone = firstValue(item, ['ntceInsttOfclTelNo','ntceInsttOfclTel','dminsttOfclTelNo']);
        const email = firstValue(item, ['ntceInsttOfclEmailAdrs','ntceInsttOfclEmail','dminsttOfclEmailAdrs']);
        const department = firstValue(item, ['ntceInsttOfclDeptNm','dminsttOfclDeptNm']);
        await query(`INSERT INTO project_contacts(project_id,role,organization,department,person_name,phone,email,source,source_url)
          VALUES ((SELECT id FROM projects WHERE source=$1 AND external_id=$2),'client',$3,$4,$5,$6,$7,'g2b_bid',$8)
          ON CONFLICT(project_id,role,organization,source) DO UPDATE SET
            department=COALESCE(EXCLUDED.department,project_contacts.department),
            person_name=COALESCE(EXCLUDED.person_name,project_contacts.person_name),
            phone=COALESCE(EXCLUDED.phone,project_contacts.phone),
            email=COALESCE(EXCLUDED.email,project_contacts.email),
            source_url=COALESCE(EXCLUDED.source_url,project_contacts.source_url),updated_at=NOW()`,
          ['g2b_bid',externalId,agencyName,department,person,phone,email,sourceUrl]);
      }
      if (r.rows[0]?.inserted) inserted++; else updated++;
    }

          job.inserted += inserted;
          job.updated += updated;
          job.skipped += skipped;
          job.pages++;
          job.current = `${g2bFormatKst(from)} ~ ${g2bFormatKst(to)} (${page}페이지)`;
          if (!items.length || items.length < 100 || (total !== null && page * 100 >= total)) break;
          page++;
          await g2bPause(150);
        }
        } catch (e) {
          if (operation === 'works') throw e;
          (job.warnings ||= []).push(`${g2bFormatKst(from)}~${g2bFormatKst(to)} 용역: ${e.message}`.slice(0, 300));
        }
        }
        if(job.onWindowSuccess)await job.onWindowSuccess(to.toISOString());
      } catch (e) {
        job.errors.push(`${g2bFormatKst(from)}~${g2bFormatKst(to)}: ${e.message}`.slice(0, 300));
        if(job.automatic)break;
      }
      job.completedWindows++;
      await g2bPause(120);
    }
    job.status = job.errors.length ? 'partial' : 'completed';
    await query("INSERT INTO ingest_logs(source,received_count,inserted_count,status,message) VALUES($1,$2,$3,$4,$5)",
      ['g2b_bid', job.received, job.inserted, job.errors.length ? 'ERROR' : 'SUCCESS',
       `${job.automatic?'automatic':'7day'} sync: updated=${job.updated}, skipped=${job.skipped}, failed_windows=${job.errors.length}, services_warnings=${(job.warnings||[]).length}`]);
  } catch (e) {
    job.status = 'failed'; job.errors.push(String(e.message));
  } finally { job.finishedAt = new Date().toISOString(); }
}
app.post('/api/admin/g2b/sync', loadUser, requireAdminRole, (req, res) => {
  if (!process.env.G2B_SERVICE_KEY) return res.status(400).json({ error: 'G2B_SERVICE_KEY 환경변수가 없습니다.' });
  if (g2bJob?.status === 'running') return res.json({ ok: true, started: false, job: g2bJob });
  g2bJob = {
    status: 'running', startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
    completedWindows: 0, totalWindows: 168, received: 0, inserted: 0, updated: 0,
    skipped: 0, pages: 0, current: '', errors: [], finishedAt: null
  };
  void g2bRunJob(g2bJob);
  res.status(202).json({ ok: true, started: true, job: g2bJob });
});
app.get('/api/admin/g2b/progress', loadUser, requireAdminRole, (req, res) => {
  res.json({ job: g2bJob });
});
app.get("/api/admin/g2b/status", loadUser, requireAdminRole, async (req,res) => {
  try {
    const r = await query("SELECT COUNT(*)::int AS total, MAX(updated_at) AS last_sync FROM projects WHERE source='g2b_bid'");
    const log = await query("SELECT status,message,created_at FROM ingest_logs WHERE source='g2b_bid' ORDER BY created_at DESC LIMIT 1");
    res.json({ ...r.rows[0], lastLog: log.rows[0] || null, configured: !!process.env.G2B_SERVICE_KEY });
  } catch(e) { res.status(500).json({error:e.message}); }
});


// Read-only building permit ingestion readiness. Never expose the API key.
app.get('/api/admin/permits/status',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const result=await query("SELECT COUNT(*)::int AS total, MAX(updated_at) AS last_updated, COUNT(*) FILTER (WHERE stage='PERMIT')::int AS permit, COUNT(*) FILTER (WHERE stage='STARTED')::int AS started, COUNT(*) FILTER (WHERE stage='COMPLETED')::int AS completed FROM projects WHERE source='arch_hub_permit'");
  const audit=await query("SELECT * FROM archhub_api_audit WHERE operation='getApBasisOulnInfo'");
  res.json({configured:!!process.env.ARCH_HUB_SERVICE_KEY,total:result.rows[0].total,last_updated:result.rows[0].last_updated,byStage:{PERMIT:result.rows[0].permit,STARTED:result.rows[0].started,COMPLETED:result.rows[0].completed},ingestion_enabled:true,seumteo:auditView(audit.rows[0])});
 }catch(e){res.status(500).json({error:'건축허가 수집 상태를 확인하지 못했습니다.'});}
});


// Admin-only safe probe of the official ArchPmsHubService operation.
// The operation URL is configured separately because the API service root is not callable.
app.post('/api/admin/permits/test',loadUser,requireAdminRole,async(req,res)=>{
 const key=process.env.ARCH_HUB_SERVICE_KEY;
 const endpoint='https://apis.data.go.kr/1613000/ArchPmsHubService/getApBasisOulnInfo';
 if(!key)return res.status(400).json({error:'ARCH_HUB_SERVICE_KEY가 설정되지 않았습니다.'});
 let url;
 try{url=new URL(endpoint);}catch{return res.status(400).json({error:'오퍼레이션 URL 형식이 올바르지 않습니다.'});}
 if(url.protocol!=='https:'||url.hostname!=='apis.data.go.kr'||!url.pathname.startsWith('/1613000/ArchPmsHubService/'))
  return res.status(400).json({error:'공식 건축HUB 오퍼레이션 URL만 허용됩니다.'});
 url.searchParams.set('serviceKey',key);
 url.searchParams.set('numOfRows','1');url.searchParams.set('pageNo','1');
 url.searchParams.set('_type','json');url.searchParams.set('sigunguCd','11680');url.searchParams.set('bjdongCd','10300');
 try{
  const response=await fetch(url,{signal:AbortSignal.timeout(15000)});
  const raw=await response.text();
  // Return only metadata, not the response body or URL, to avoid accidental key disclosure.
  let parsed;try{parsed=JSON.parse(raw)}catch{}
  const header=parsed?.response?.header||{};
  res.json({httpStatus:response.status,contentType:response.headers.get('content-type')||'',json:!!parsed,
   resultCode:String(header.resultCode||''),resultMsg:String(header.resultMsg||'').slice(0,160),
   hasItems:!!parsed?.response?.body?.items,hasTotalCount:parsed?.response?.body?.totalCount!==undefined,
   sample:(()=>{const v=parsed?.response?.body?.items?.item;return summarizeArchhubProbe(Array.isArray(v)?v:v?[v]:[]);})(),
   note:'공식 가이드의 강남구 개포동 샘플 지역에 대한 읽기 전용 연결 시험입니다. 데이터 저장은 하지 않습니다.'});
 }catch(e){res.status(502).json({error:e.name==='TimeoutError'?'API 응답 시간 초과':'건축HUB API 연결 실패'});}
});


let permitJob=null;
async function savePermitJob(job){
 try{
  if(!job.dbId){
   const result=await query("INSERT INTO permit_ingest_jobs(status,job_data) VALUES($1,$2::jsonb) RETURNING id",[job.status,JSON.stringify(job)]);
   job.dbId=String(result.rows[0].id);
  }
  await query("UPDATE permit_ingest_jobs SET status=$1,job_data=$2::jsonb,updated_at=NOW() WHERE id=$3",[job.status,JSON.stringify(job),job.dbId]);
 }catch(e){console.error('Permit job log:',e.message);}
}

async function permitSync(job,opts){
 try{
  const key=process.env.ARCH_HUB_SERVICE_KEY;
  if(!opts.automatic)await query("INSERT INTO auto_permit_regions(sigungu_cd,bjdong_cd) VALUES($1,$2) ON CONFLICT DO NOTHING",[opts.sigunguCd,opts.bjdongCd]);
  const firstPage=opts.startPage||1,lastPage=firstPage+(opts.pageBudget||20)-1;
  for(let page=firstPage;page<=lastPage;page++){
   if(opts.beforePage)await opts.beforePage();
   const url=new URL('https://apis.data.go.kr/1613000/ArchPmsHubService/getApBasisOulnInfo');
   for(const [k,v] of Object.entries({serviceKey:key,_type:'json',sigunguCd:opts.sigunguCd,bjdongCd:opts.bjdongCd,startDate:opts.startDate,endDate:opts.endDate,numOfRows:'100',pageNo:String(page)})){if(v)url.searchParams.set(k,v);}
   const response=await fetch(url,{signal:AbortSignal.timeout(20000)});
   if(!response.ok)throw Error('건축HUB HTTP 오류 '+response.status+' (페이지 '+page+')');
   const raw=await response.text();let data;
   try{data=JSON.parse(raw);}catch{throw Error('건축HUB JSON 형식이 아닌 응답 (페이지 '+page+', 형식 '+String(response.headers.get('content-type')||'미확인').slice(0,60)+')');}
   const header=data?.response?.header||data?.Response?.header||{};
   const resultCode=String(header.resultCode??header.resultcode??'');
   if(resultCode!=='00'&&resultCode!=='0'){
    const resultMsg=String(header.resultMsg||header.resultmsg||'응답 오류').replace(/[\\r\\n]/g,' ').slice(0,120);
    throw Error('건축HUB API 오류 '+(resultCode||'코드 없음')+' (페이지 '+page+'): '+resultMsg);
   }
   const body=data?.response?.body||data?.Response?.body;
   if(!body||typeof body!=='object')throw Error('건축HUB 응답 본문 누락 (페이지 '+page+')');
   const entries=body.items?.item;
   const items=Array.isArray(entries)?entries:entries?[entries]:[];
   job.received+=items.length;job.pages=page;
   for(const item of items){
    const id=String(item.mgmPmsrgstPk||'').trim();
    const address=String(item.platPlc||'').trim();
    if(!id||!address){job.skipped++;continue;}
    const {permit,started,completed,stage}=permitLifecycle(item);
    job.byStage??={PERMIT:0,STARTED:0,COMPLETED:0,UNKNOWN:0};
    const name=String(item.bldNm||'').trim()||address+' 건축인허가';
    const region=address.split(/\s+/)[0]||null;
    const area=Number(item.totArea);
    const result=await query(`INSERT INTO projects(source,external_id,name,address,region,district,building_type,stage,permit_date,start_date,completion_date,area_sqm,source_url,source_updated_at)
      VALUES('arch_hub_permit',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      ON CONFLICT(source,external_id) DO UPDATE SET name=EXCLUDED.name,address=EXCLUDED.address,region=EXCLUDED.region,district=EXCLUDED.district,building_type=EXCLUDED.building_type,stage=CASE WHEN COALESCE(EXCLUDED.completion_date,projects.completion_date) IS NOT NULL THEN 'COMPLETED' WHEN COALESCE(EXCLUDED.start_date,projects.start_date) IS NOT NULL THEN 'STARTED' WHEN COALESCE(EXCLUDED.permit_date,projects.permit_date) IS NOT NULL THEN 'PERMIT' ELSE 'UNKNOWN' END,permit_date=COALESCE(EXCLUDED.permit_date,projects.permit_date),start_date=COALESCE(EXCLUDED.start_date,projects.start_date),completion_date=COALESCE(EXCLUDED.completion_date,projects.completion_date),area_sqm=EXCLUDED.area_sqm,source_url=EXCLUDED.source_url,source_updated_at=EXCLUDED.source_updated_at,updated_at=NOW()
      RETURNING (xmax=0) AS inserted,stage`,
      [id,name.slice(0,500),address,region,address.split(/\s+/)[1]||null,String(item.mainPurpsCdNm||'').slice(0,300)||null,stage,permit,started,completed,Number.isFinite(area)&&area>0?area:null,
      'https://www.data.go.kr/data/15136267/openapi.do',permitDate(item.crtnDay)]);
    if(result.rows[0]?.inserted)job.inserted++;else job.updated++;
    job.byStage[result.rows[0]?.stage||stage]++;
   }
   await recordAudit(query,items,body.totalCount);
   job.total=Number(body.totalCount)||0;
   job.hasMore=!!items.length&&items.length===100&&!(job.total>0&&page*100>=job.total);
   job.nextPage=job.hasMore?page+1:1;
   if(!job.hasMore)break;
   if(page===lastPage&&!opts.automatic)throw Error('안전 제한 2000건에 도달했습니다. 일부 자료만 저장되었습니다. 날짜 범위를 지정하거나 분할 수집하세요.');
  }
  job.status='completed';
  job.note=job.received===0?'조회된 원천 자료가 없습니다. 지역코드 또는 기간을 확인하세요.': '국토교통부 건축HUB 자료 저장 완료. 준공은 사용승인일 확인 기준입니다.';
 }catch(e){job.status='failed';job.error=String(e.message).slice(0,200);}
 finally{job.finishedAt=new Date().toISOString();await savePermitJob(job);}
}
app.post('/api/admin/permits/sync',loadUser,requireAdminRole,(req,res)=>{
 if(!process.env.ARCH_HUB_SERVICE_KEY)return res.status(400).json({error:'ARCH_HUB_SERVICE_KEY 미설정'});
 if(permitJob?.status==='running')return res.status(409).json({error:'이미 수집 중입니다.'});
 const {sigunguCd,bjdongCd,startDate,endDate}=req.body||{};
 const initialLoad=req.body?.initialLoad===true;
 if(!/^\d{5}$/.test(String(sigunguCd||''))||!/^\d{5}$/.test(String(bjdongCd||'')))return res.status(400).json({error:'시군구코드와 법정동코드는 각각 5자리여야 합니다.'});
 if(!initialLoad){
 if(!/^\d{8}$/.test(String(startDate||''))||!/^\d{8}$/.test(String(endDate||''))||startDate>endDate)return res.status(400).json({error:'날짜는 YYYYMMDD 형식이어야 합니다.'});
 const from=Date.parse(startDate.slice(0,4)+'-'+startDate.slice(4,6)+'-'+startDate.slice(6,8));
 const to=Date.parse(endDate.slice(0,4)+'-'+endDate.slice(4,6)+'-'+endDate.slice(6,8));
 if(!permitDate(startDate)||!permitDate(endDate)||!Number.isFinite(from)||!Number.isFinite(to)||to-from>29*86400000)return res.status(400).json({error:'한 번에 최대 30일까지만 수집할 수 있습니다.'});
 }
 permitJob={status:'running',received:0,inserted:0,updated:0,skipped:0,pages:0,total:0,startedAt:new Date().toISOString()};
 void (async()=>{await savePermitJob(permitJob);await permitSync(permitJob,{sigunguCd,bjdongCd,startDate:initialLoad?undefined:startDate,endDate:initialLoad?undefined:endDate});})();
 res.status(202).json({job:permitJob});
});






app.get('/api/admin/permits/data-quality',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const totals=await query(`SELECT COUNT(*)::int AS total,
   COUNT(*) FILTER (WHERE permit_date IS NULL)::int AS missing_permit_date,
   COUNT(*) FILTER (WHERE address IS NULL OR BTRIM(address)='')::int AS missing_address,
   COUNT(*) FILTER (WHERE building_type IS NULL OR BTRIM(building_type)='')::int AS missing_building_type,
   COUNT(*) FILTER (WHERE area_sqm IS NULL OR area_sqm<=0)::int AS missing_area,
   COUNT(*) FILTER (WHERE stage='UNKNOWN')::int AS unknown_stage,
   COUNT(*) FILTER (WHERE external_id IS NULL OR BTRIM(external_id)='')::int AS missing_external_id
   FROM projects WHERE source='arch_hub_permit'`);
  const duplicates=await query(`SELECT COUNT(*)::int AS duplicate_groups FROM (
    SELECT external_id FROM projects WHERE source='arch_hub_permit' AND external_id IS NOT NULL GROUP BY external_id HAVING COUNT(*)>1
   ) d`);
  const recent=await query(`SELECT id,name,address,permit_date AS "permitDate",building_type AS "buildingType",area_sqm AS "areaSqm",stage,
   CASE WHEN permit_date IS NULL THEN '허가일 없음'
        WHEN building_type IS NULL OR BTRIM(building_type)='' THEN '용도 없음'
        WHEN area_sqm IS NULL OR area_sqm<=0 THEN '면적 없음'
        WHEN stage='UNKNOWN' THEN '단계 미확인'
        ELSE '기타' END AS issue
   FROM projects WHERE source='arch_hub_permit'
    AND (permit_date IS NULL OR building_type IS NULL OR BTRIM(building_type)='' OR area_sqm IS NULL OR area_sqm<=0 OR stage='UNKNOWN')
   ORDER BY updated_at DESC LIMIT 30`);
  res.json({summary:{...totals.rows[0],duplicateGroups:duplicates.rows[0].duplicate_groups},recentIssues:recent.rows,
   note:'누락값은 원천 API 미제공일 수 있으며 실제 수집 누락을 뜻하지 않습니다. 외부 원천 데이터와 대조한 완전성 검증은 포함되지 않습니다.'});
 }catch(e){res.status(500).json({error:'건축허가 데이터 품질 분석 실패'});}
});

app.get('/api/admin/permits/region-queues',loadUser,requireAdminRole,async(req,res)=>{
 try{const r=await query("SELECT id,label,query_text AS \"queryText\",status,next_batch AS \"nextBatch\",jsonb_array_length(regions) AS \"regionCount\",created_at AS \"createdAt\" FROM permit_region_queues ORDER BY id DESC LIMIT 50");res.json({queues:r.rows});}
 catch(e){res.status(500).json({error:'저장된 수집 목록 조회 실패'});}
});
app.post('/api/admin/permits/region-queues',loadUser,requireAdminRole,async(req,res)=>{
 const q=String(req.body?.q||'').trim(),label=String(req.body?.label||q).trim();
 if(q.length<2||q.length>100||!label||label.length>100)return res.status(400).json({error:'지역 검색어와 목록 이름은 2~100자여야 합니다.'});
 try{
  const r=await query("SELECT code,name FROM permit_legal_dong_codes WHERE active=TRUE AND name ILIKE $1 ORDER BY code LIMIT 200",['%'+q+'%']);
  if(!r.rows.length)return res.status(404).json({error:'일치하는 법정동이 없습니다.'});
  const regions=r.rows.map(x=>({name:x.name,code:x.code,sigunguCd:x.code.slice(0,5),bjdongCd:x.code.slice(5,10)}));
  const saved=await query("INSERT INTO permit_region_queues(label,query_text,regions) VALUES($1,$2,$3::jsonb) RETURNING id",[label,q,JSON.stringify(regions)]);
  res.json({id:saved.rows[0].id,regionCount:regions.length,batchCount:Math.ceil(regions.length/20),status:'prepared'});
 }catch(e){res.status(500).json({error:'수집 목록 저장 실패'});}
});



app.get('/api/admin/permits/region-queues/:id/status',loadUser,requireAdminRole,async(req,res)=>{
 if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'잘못된 목록 ID'});
 try{
  const r=await query("SELECT id,label,status,next_batch AS \"nextBatch\",jsonb_array_length(regions) AS \"regionCount\",next_region AS \"nextRegion\",updated_at AS \"updatedAt\",last_error AS \"lastError\",failed_region AS \"failedRegion\",failed_at AS \"failedAt\" FROM permit_region_queues WHERE id=$1",[req.params.id]);
  if(!r.rows.length)return res.status(404).json({error:'저장 목록 없음'});
  const q=r.rows[0],batchCount=Math.ceil(q.regionCount/20);
  const active=permitJob?.status==='running'&&String(permitJob.queueId)===String(q.id)?{
   completedRegions:permitJob.completedRegions||0,regionCount:permitJob.regionCount||0,
   received:permitJob.received||0,inserted:permitJob.inserted||0,updated:permitJob.updated||0,
   startedAt:permitJob.startedAt||null
  }:null;
  res.json({queue:{...q,batchCount,percent:batchCount?Math.round(q.nextBatch/batchCount*100):100},active});
 }catch(e){res.status(500).json({error:'작업 진행 상태 조회 실패'});}
});

app.post('/api/admin/permits/region-queues/:id/run-next',loadUser,requireAdminRole,async(req,res)=>{
 if(!process.env.ARCH_HUB_SERVICE_KEY)return res.status(400).json({error:'ARCH_HUB_SERVICE_KEY 미설정'});
 if(permitJob?.status==='running')return res.status(409).json({error:'다른 수집 작업이 진행 중입니다.'});
 if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'잘못된 목록 ID'});
 const {startDate,endDate}=req.body||{};
 if(!permitDate(startDate)||!permitDate(endDate)||startDate>endDate||Date.parse(permitDate(endDate))-Date.parse(permitDate(startDate))>29*86400000)return res.status(400).json({error:'수집 기간은 최대 30일이어야 합니다.'});
 const runToken=crypto.randomUUID();
 let queue;
 try{
  const result=await query("SELECT id,regions,next_batch,next_region,run_start_date,run_end_date,status FROM permit_region_queues WHERE id=$1",[req.params.id]);
  queue=result.rows[0];
  if(!queue)return res.status(404).json({error:'저장 목록 없음'});
  if(queue.status==='completed'||queue.next_batch*20>=queue.regions.length)return res.status(409).json({error:'모든 묶음이 완료되었습니다.'});
  if(queue.run_start_date&&(queue.run_start_date!==startDate||queue.run_end_date!==endDate))return res.status(409).json({error:'이 목록은 이전에 선택한 기간으로만 이어서 수집할 수 있습니다. 새 기간은 새 목록으로 저장하세요.'});
  const locked=await query("UPDATE permit_region_queues SET status='running',run_token=$3,run_start_date=COALESCE(run_start_date,$4),run_end_date=COALESCE(run_end_date,$5),last_error=NULL,failed_region=NULL,failed_at=NULL,updated_at=NOW() WHERE id=$1 AND next_batch=$2 AND status IN ('prepared','failed') AND (run_start_date IS NULL OR (run_start_date=$4 AND run_end_date=$5)) RETURNING id",[queue.id,queue.next_batch,runToken,startDate,endDate]);
  if(!locked.rows.length)return res.status(409).json({error:'수집 목록 상태를 확인하세요.'});
 }catch(e){return res.status(500).json({error:'수집 목록 준비 실패'});}
 const regions=queue.regions.slice(queue.next_batch*20,(queue.next_batch+1)*20);
 permitJob={status:'running',queueId:queue.id,runToken,batchNumber:queue.next_batch+1,regionCount:regions.length,completedRegions:queue.next_region||0,received:0,inserted:0,updated:0,skipped:0,pages:0,total:0,startedAt:new Date().toISOString()};
 const job=permitJob;
 // Refresh the persisted lease timestamp while a region's API pages are in flight.
 // A stale recovery may only run after 60 minutes without this heartbeat.
 let heartbeatBusy=false;
 const heartbeat=setInterval(()=>{
  if(heartbeatBusy||job.status!=='running')return;
  heartbeatBusy=true;
  query("UPDATE permit_region_queues SET updated_at=NOW() WHERE id=$1 AND next_batch=$2 AND status='running' AND run_token=$3",[queue.id,queue.next_batch,runToken])
   .catch(e=>{console.error('Permit queue heartbeat failed:',e.message);})
   .finally(()=>{heartbeatBusy=false;});
 },30000);
 heartbeat.unref?.();
 void (async()=>{
  let currentRegion=null;
  try{
   await savePermitJob(job);
   for(let regionIndex=queue.next_region||0;regionIndex<regions.length;regionIndex++){
    const region=regions[regionIndex];
    currentRegion=region;
    const child={status:'running',received:0,inserted:0,updated:0,skipped:0,pages:0,total:0,startedAt:new Date().toISOString()};
    const owner=await query("SELECT 1 FROM permit_region_queues WHERE id=$1 AND next_batch=$2 AND status='running' AND run_token=$3",[queue.id,queue.next_batch,runToken]);
    if(!owner.rows.length)throw Error('작업 실행 권한이 만료되었습니다.');
    await permitSync(child,{sigunguCd:region.sigunguCd,bjdongCd:region.bjdongCd,startDate,endDate});
    for(const key of ['received','inserted','updated','skipped','pages'])job[key]+=child[key];
    if(child.status!=='completed')throw Error(region.name+': '+(child.error||'수집 실패'));
    job.completedRegions++;
    const checkpoint=await query("UPDATE permit_region_queues SET next_region=$4,updated_at=NOW() WHERE id=$1 AND next_batch=$2 AND status='running' AND run_token=$3 RETURNING id",[queue.id,queue.next_batch,runToken,regionIndex+1]);
    if(!checkpoint.rows.length)throw Error('수집 실행 권한이 만료되었습니다.');
    await savePermitJob(job);
   }
   const advanced=await query("UPDATE permit_region_queues SET next_batch=next_batch+1,next_region=0,run_token=NULL,status=CASE WHEN (next_batch+1)*20>=jsonb_array_length(regions) THEN 'completed' ELSE 'prepared' END,updated_at=NOW() WHERE id=$1 AND next_batch=$2 AND status='running' AND run_token=$3 RETURNING next_batch",[queue.id,queue.next_batch,runToken]);
   if(!advanced.rows.length)throw Error('완료 위치 저장 충돌');
   job.status='completed';
  }catch(e){
   job.status='failed';job.error=String(e.message).slice(0,500);
   await query("UPDATE permit_region_queues SET status='failed',last_error=$4,failed_region=$5,failed_at=NOW(),run_token=NULL,updated_at=NOW() WHERE id=$1 AND next_batch=$2 AND status='running' AND run_token=$3",[queue.id,queue.next_batch,runToken,job.error,typeof currentRegion==='object'&&currentRegion?String(currentRegion.name||currentRegion.sigunguCd+'-'+currentRegion.bjdongCd).slice(0,200):null]).catch(()=>{});
  }finally{clearInterval(heartbeat);job.finishedAt=new Date().toISOString();await savePermitJob(job).catch(()=>{});}
 })();
 res.status(202).json({job});
});


app.post('/api/admin/permits/region-queues/:id/recover-stale',loadUser,requireAdminRole,async(req,res)=>{
 if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'잘못된 목록 ID'});
 if(permitJob?.status==='running'&&String(permitJob.queueId)===req.params.id)return res.status(409).json({error:'현재 서버에서 수집 중이므로 복구할 수 없습니다.'});
 try{
  const r=await query("UPDATE permit_region_queues SET status='failed',run_token=NULL,updated_at=NOW() WHERE id=$1 AND status='running' AND updated_at < NOW()-INTERVAL '60 minutes' RETURNING id,next_batch AS \"nextBatch\"",[req.params.id]);
  if(!r.rows.length)return res.status(409).json({error:'중단된 작업이 없거나 마지막 시작 후 60분이 지나지 않았습니다.'});
  res.json({queue:r.rows[0],message:'중단된 작업을 재시도 가능 상태로 변경했습니다. 완료 위치는 유지됩니다.'});
 }catch(e){res.status(500).json({error:'중단 작업 복구 실패'});}
});

app.post('/api/admin/permits/region-queues/:id/checkpoint',loadUser,requireAdminRole,async(req,res)=>{
 if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'잘못된 목록 ID'});
 const nextBatch=Number(req.body?.nextBatch);
 if(!Number.isSafeInteger(nextBatch)||nextBatch<0)return res.status(400).json({error:'완료 묶음 수는 0 이상의 정수여야 합니다.'});
 try{
  const r=await query("UPDATE permit_region_queues SET next_batch=$2,next_region=CASE WHEN $2>next_batch THEN 0 ELSE next_region END,status=CASE WHEN $2>=CEIL(jsonb_array_length(regions)/20.0) THEN 'completed' ELSE 'prepared' END,updated_at=NOW() WHERE id=$1 AND $2<=CEIL(jsonb_array_length(regions)/20.0) AND $2>=next_batch AND status <> 'running' RETURNING id,next_batch AS \"nextBatch\",status",[req.params.id,nextBatch]);
  if(!r.rows.length)return res.status(409).json({error:'목록이 없거나 완료 위치가 유효하지 않습니다. 이미 완료한 위치로 되돌릴 수 없습니다.'});
  res.json({queue:r.rows[0]});
 }catch(e){res.status(500).json({error:'완료 위치 저장 실패'});}
});

app.get('/api/admin/permits/region-queues/:id',loadUser,requireAdminRole,async(req,res)=>{
 if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'잘못된 목록 ID'});
 try{const r=await query("SELECT id,label,query_text AS \"queryText\",regions,status,next_batch AS \"nextBatch\" FROM permit_region_queues WHERE id=$1",[req.params.id]);if(!r.rows.length)return res.status(404).json({error:'목록 없음'});res.json({queue:r.rows[0]});}
 catch(e){res.status(500).json({error:'수집 목록 상세 조회 실패'});}
});

app.get('/api/admin/permits/legal-dong/queue-preview',loadUser,requireAdminRole,async(req,res)=>{
 const q=String(req.query.q||'').trim();
 if(q.length<2||q.length>100)return res.status(400).json({error:'지역 검색어는 2~100자여야 합니다.'});
 try{
  const pattern='%'+q+'%';
  const result=await query("SELECT code,name FROM permit_legal_dong_codes WHERE active=TRUE AND name ILIKE $1 ORDER BY code LIMIT 200",[pattern]);
  const total=await query("SELECT COUNT(*)::int AS total FROM permit_legal_dong_codes WHERE active=TRUE AND name ILIKE $1",[pattern]);
  const regions=result.rows.map(x=>({name:x.name,code:x.code,sigunguCd:x.code.slice(0,5),bjdongCd:x.code.slice(5,10)}));
  const batches=[];
  for(let i=0;i<regions.length;i+=20)batches.push({number:batches.length+1,regions:regions.slice(i,i+20)});
  res.json({total:total.rows[0].total,prepared:regions.length,truncated:total.rows[0].total>200,batches});
 }catch(e){res.status(500).json({error:'수집 작업 목록 생성 실패'});}
});

app.get('/api/admin/permits/legal-dong/batch-preview',loadUser,requireAdminRole,async(req,res)=>{
 const q=String(req.query.q||'').trim();
 const offset=Number(req.query.offset||0);
 if(q.length<2||q.length>100||!Number.isSafeInteger(offset)||offset<0||offset>100000)return res.status(400).json({error:'검색어 2자 이상 및 유효한 시작 위치가 필요합니다.'});
 try{
  const pattern='%'+q+'%';
  const r=await query("SELECT code,name FROM permit_legal_dong_codes WHERE active=TRUE AND name ILIKE $1 ORDER BY code LIMIT 20 OFFSET $2",[pattern,offset]);
  const count=await query("SELECT COUNT(*)::int AS total FROM permit_legal_dong_codes WHERE active=TRUE AND name ILIKE $1",[pattern]);
  res.json({total:count.rows[0].total,offset,regions:r.rows.map(x=>({name:x.name,code:x.code,sigunguCd:x.code.slice(0,5),bjdongCd:x.code.slice(5,10)}))});
 }catch(e){res.status(500).json({error:'수집 대상 미리보기 실패'});}
});

app.get('/api/admin/permits/legal-dong',loadUser,requireAdminRole,async(req,res)=>{
 const term=String(req.query.q||'').trim();
 if(term.length<2)return res.json({regions:[]});
 try{
  const pattern='%'+term.replace(/[\\%_]/g,'\\$&')+'%';
  const r=await query("SELECT code,name FROM permit_legal_dong_codes WHERE active=TRUE AND (name ILIKE $1 OR code LIKE $2) ORDER BY name LIMIT 50",[pattern,term+'%']);
  res.json({regions:r.rows.map(x=>({name:x.name,code:x.code,sigunguCd:x.code.slice(0,5),bjdongCd:x.code.slice(5,10)}))});
 }catch(e){res.status(500).json({error:'법정동 검색 실패'});}
});
app.post('/api/admin/permits/legal-dong/import',loadUser,requireAdminRole,async(req,res)=>{
 const rows=req.body?.rows;
 if(!Array.isArray(rows)||rows.length<1||rows.length>1000)return res.status(400).json({error:'한 번에 1~1000개 코드만 등록할 수 있습니다.'});
 const normalized=rows.map(x=>({code:String(x?.code||'').trim(),name:String(x?.name||'').trim(),active:x?.active!==false&&String(x?.active||'')!=='폐지'}));
 if(normalized.some(x=>!/^\d{10}$/.test(x.code)||!x.name||x.name.length>250))return res.status(400).json({error:'10자리 법정동코드와 250자 이내 지역명이 필요합니다.'});
 try{
  let count=0;
  for(const x of normalized){await query("INSERT INTO permit_legal_dong_codes(code,name,active) VALUES($1,$2,$3) ON CONFLICT(code) DO UPDATE SET name=EXCLUDED.name,active=EXCLUDED.active,updated_at=NOW()",[x.code,x.name,x.active]);count++;}
  res.json({imported:count});
 }catch(e){res.status(500).json({error:'법정동 등록 실패: '+e.message});}
});

app.get('/api/admin/permits/regions',loadUser,requireAdminRole,async(req,res)=>{
 try{const r=await query("SELECT id,label,sigungu_cd AS \"sigunguCd\",bjdong_cd AS \"bjdongCd\" FROM permit_region_presets ORDER BY label ASC LIMIT 500");res.json({regions:r.rows});}
 catch(e){res.status(500).json({error:'지역 목록 조회 실패'});}
});
app.post('/api/admin/permits/regions',loadUser,requireAdminRole,async(req,res)=>{
 const label=String(req.body?.label||'').trim(),sigunguCd=String(req.body?.sigunguCd||''),bjdongCd=String(req.body?.bjdongCd||'');
 if(!label||label.length>100||!/^\d{5}$/.test(sigunguCd)||!/^\d{5}$/.test(bjdongCd))return res.status(400).json({error:'지역명(100자 이내)과 5자리 코드 두 개가 필요합니다.'});
 try{const r=await query("INSERT INTO permit_region_presets(label,sigungu_cd,bjdong_cd) VALUES($1,$2,$3) ON CONFLICT(sigungu_cd,bjdong_cd) DO UPDATE SET label=EXCLUDED.label RETURNING id",[label,sigunguCd,bjdongCd]);res.json({id:r.rows[0].id});}
 catch(e){res.status(500).json({error:'지역 저장 실패'});}
});
app.delete('/api/admin/permits/regions/:id',loadUser,requireAdminRole,async(req,res)=>{
 if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'잘못된 지역 ID'});
 try{await query("DELETE FROM permit_region_presets WHERE id=$1",[req.params.id]);res.json({ok:true});}
 catch(e){res.status(500).json({error:'지역 삭제 실패'});}
});




app.get('/api/admin/permits/regional-leads',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const region=String(req.query.region||'').trim();
  if(!region||region.length>100)return res.status(400).json({error:'지역명을 1~100자로 입력하세요.'});
  const profile=profiles[req.query.profile]?req.query.profile:'automation';
  const limit=Math.min(100,Math.max(1,Number.parseInt(req.query.limit,10)||30));
  const stage=String(req.query.stage||'ALL');
  const days=Number(req.query.days||0);
  const registration=String(req.query.registration||'ALL');
  if(!['ALL','PERMIT','STARTED','UNKNOWN'].includes(stage)||![0,7,30,90].includes(days)||!['ALL','UNREGISTERED','REGISTERED'].includes(registration))
   return res.status(400).json({error:'필터 조건을 확인하세요.'});
  const result=await query(`SELECT p.*, (SELECT COUNT(*)::int FROM project_contacts c WHERE c.project_id=p.id) AS contact_count,
   (SELECT sp.status FROM sales_pipeline sp WHERE sp.project_id=p.id AND sp.user_key=$2) AS pipeline_status
   FROM projects p WHERE p.source='arch_hub_permit'
   AND COALESCE(NULLIF(BTRIM(p.region),''),'지역 미확인')=$1
   AND ($3='ALL' OR p.stage=$3)
   AND ($4::int=0 OR p.created_at>=NOW()-($4::int*INTERVAL '1 day'))
   AND ($5='ALL' OR ($5='REGISTERED' AND EXISTS(SELECT 1 FROM sales_pipeline sp WHERE sp.project_id=p.id AND sp.user_key=$2))
    OR ($5='UNREGISTERED' AND NOT EXISTS(SELECT 1 FROM sales_pipeline sp WHERE sp.project_id=p.id AND sp.user_key=$2)))
   ORDER BY p.updated_at DESC LIMIT 2000`,[region,String(req.user.id),stage,days,registration]);
  const now=Date.now();
  const rows=result.rows.map(p=>{
   const base=scoreProject(p,profile);
   const days=p.permit_date?Math.floor((now-new Date(p.permit_date).getTime())/86400000):null;
   const freshness=days!==null&&days>=0&&days<=90?15:days!==null&&days>=0&&days<=365?8:0;
   const early=p.stage==='PERMIT'?10:0;
   const dataQuality=(p.address?3:0)+(p.permit_date?2:0)+(p.owner?3:0)+(Number(p.contact_count)>0?2:0);
   const score=Math.min(100,Math.round(base*0.65+freshness+early+dataQuality));
   const reasons=[];
   if(early)reasons.push('허가 단계');
   if(freshness)reasons.push('최근 허가일');
   if(base>=50)reasons.push('업종·규모 적합');
   if(Number(p.contact_count)>0)reasons.push('연락처 등록');
   return {id:p.id,name:p.name,address:p.address,region:p.region,buildingType:p.building_type,
    stage:p.stage,permitDate:p.permit_date,areaSqm:p.area_sqm,contactCount:p.contact_count,pipelineStatus:p.pipeline_status||null,score,reasons};
  }).sort((a,b)=>b.score-a.score||(new Date(b.permitDate||0)-new Date(a.permitDate||0))).slice(0,limit);
  res.json({region,profile:profiles[profile].label,stage,days,registration,rows,scanned:result.rows.length,
   note:'필터 적용 후 최근 갱신 2,000건 중 휴리스틱 우선순위입니다. 기간 필터는 건축허가일이 아닌 DB 최초 등록일 기준입니다. 실제 수주 가능성이나 해당 지역 전체 현장 순위를 보장하지 않습니다.'});
 }catch(e){res.status(500).json({error:'지역별 건축허가 영업 후보 조회 실패'});}
});

app.get('/api/admin/permits/regional-opportunities',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const days=Number(req.query.days||30);
  if(![7,30,90].includes(days))return res.status(400).json({error:'기간은 7·30·90일 중 선택하세요.'});
  const result=await query(`SELECT COALESCE(NULLIF(BTRIM(region),''),'지역 미확인') AS region,
   COUNT(*)::int AS "totalSites",
   COUNT(*) FILTER (WHERE created_at>=NOW()-($1::int*INTERVAL '1 day'))::int AS "newSites",
   COUNT(*) FILTER (WHERE updated_at>=NOW()-($1::int*INTERVAL '1 day'))::int AS "updatedSites",
   COUNT(*) FILTER (WHERE stage='PERMIT')::int AS "permitStage",
   COUNT(*) FILTER (WHERE stage='STARTED')::int AS "startedStage",
   COUNT(*) FILTER (WHERE stage='UNKNOWN')::int AS "unknownStage",
   COUNT(*) FILTER (WHERE created_at>=NOW()-($1::int*INTERVAL '1 day') AND stage='PERMIT')::int AS "newPermitStage"
   FROM projects WHERE source='arch_hub_permit'
   GROUP BY COALESCE(NULLIF(BTRIM(region),''),'지역 미확인')
   ORDER BY "newSites" DESC,"totalSites" DESC,region ASC LIMIT 100`,[days]);
  res.json({days,regions:result.rows,note:'지역은 원천 주소 첫 단어를 사용한 간이 구분입니다. 신규 현장은 DB 최초 등록 시각 기준이며 실제 건축허가일 기준이 아닙니다. 인허가 단계 현장 수는 영업 가능성을 판단하기 위한 참고값이지 실제 수주 가능 현장 수가 아닙니다.'});
 }catch(e){res.status(500).json({error:'지역별 건축허가 현장 분석 실패'});}
});

app.get('/api/admin/permits/ingestion-summary',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const period=Number(req.query.days||30);
  if(![7,30,90].includes(period))return res.status(400).json({error:'기간은 7·30·90일 중 선택하세요.'});
  const jobs=await query(`SELECT
   COUNT(*)::int AS "jobCount",
   COUNT(*) FILTER (WHERE status='completed')::int AS "completedJobs",
   COUNT(*) FILTER (WHERE status='failed')::int AS "failedJobs",
   COUNT(*) FILTER (WHERE status='partial')::int AS "partialJobs",
   COUNT(*) FILTER (WHERE status='running')::int AS "runningJobs",
   COALESCE(SUM(CASE WHEN status IN ('completed','failed','partial') THEN
    CASE WHEN (job_data->>'received') ~ '^[0-9]+$' THEN (job_data->>'received')::bigint ELSE 0 END ELSE 0 END),0)::text AS "receivedRows",
   COALESCE(SUM(CASE WHEN status IN ('completed','failed','partial') THEN
    CASE WHEN (job_data->>'inserted') ~ '^[0-9]+$' THEN (job_data->>'inserted')::bigint ELSE 0 END ELSE 0 END),0)::text AS "insertOperations",
   COALESCE(SUM(CASE WHEN status IN ('completed','failed','partial') THEN
    CASE WHEN (job_data->>'updated') ~ '^[0-9]+$' THEN (job_data->>'updated')::bigint ELSE 0 END ELSE 0 END),0)::text AS "updateOperations"
   FROM permit_ingest_jobs WHERE created_at>=NOW()-($1::int*INTERVAL '1 day')`,[period]);
  const projects=await query(`SELECT COUNT(*)::int AS "totalPermitProjects",
   COUNT(*) FILTER (WHERE created_at>=NOW()-($1::int*INTERVAL '1 day'))::int AS "newProjectRows",
   COUNT(*) FILTER (WHERE updated_at>=NOW()-($1::int*INTERVAL '1 day'))::int AS "recentlyUpdatedRows"
   FROM projects WHERE source='arch_hub_permit'`,[period]);
  const failures=await query(`SELECT id,updated_at AS "updatedAt",LEFT(COALESCE(job_data->>'error',''),200) AS error
   FROM permit_ingest_jobs WHERE status='failed' AND created_at>=NOW()-($1::int*INTERVAL '1 day')
   ORDER BY updated_at DESC LIMIT 5`,[period]);
  res.json({days:period,jobs:jobs.rows[0],projects:projects.rows[0],recentFailures:failures.rows,
   note:'작업별 수신·저장·갱신은 처리 횟수 합계로 중복될 수 있습니다. 신규 현장은 projects 테이블의 생성 시각 기준이며 수집 완료 시각이나 실제 허가일 기준이 아닙니다. 실행 중인 작업은 처리 합계에서 제외합니다.'});
 }catch(e){res.status(500).json({error:'건축허가 수집 현황 집계 실패'});}
});

app.get('/api/admin/permits/quality-history',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const history=await query(`SELECT id,status,created_at AS "createdAt",updated_at AS "updatedAt",
    job_data->>'queueId' AS "queueId",job_data->>'batchNumber' AS "batchNumber",
    job_data->>'error' AS "error",
    COALESCE(NULLIF(job_data->>'received','')::int,0) AS received,
    COALESCE(NULLIF(job_data->>'inserted','')::int,0) AS inserted,
    COALESCE(NULLIF(job_data->>'updated','')::int,0) AS updated
    FROM permit_ingest_jobs ORDER BY id DESC LIMIT 30`);
  const quality=await query(`SELECT COUNT(*)::int AS total,
    COUNT(*) FILTER (WHERE permit_date IS NULL)::int AS "missingPermitDate",
    COUNT(*) FILTER (WHERE address IS NULL OR BTRIM(address)='')::int AS "missingAddress",
    COUNT(*) FILTER (WHERE area_sqm IS NULL OR area_sqm<=0)::int AS "missingArea"
    FROM projects WHERE source='arch_hub_permit'`);
  res.json({history:history.rows,quality:quality.rows[0],
   note:'수집 이력은 작업별 처리량이고 품질 집계는 현재 DB 전체의 스냅샷입니다.'});
 }catch(e){res.status(500).json({error:'수집 이력 및 품질 조회 실패'});}
});
app.get('/api/admin/permits/history',loadUser,requireAdminRole,async(req,res)=>{try{const result=await query("SELECT id,status,job_data,created_at,updated_at FROM permit_ingest_jobs ORDER BY id DESC LIMIT 30");res.json({jobs:result.rows});}catch(e){res.status(500).json({error:e.message});}});
app.get('/api/admin/permits/progress',loadUser,requireAdminRole,(req,res)=>res.json({job:permitJob}));


app.post('/api/admin/permits/recover',loadUser,requireAdminRole,async(req,res)=>{
 if(!process.env.ARCH_HUB_SERVICE_KEY)return res.status(400).json({error:'ARCH_HUB_SERVICE_KEY 미설정'});
 if(permitJob?.status==='running')return res.status(409).json({error:'현재 수집 작업이 진행 중입니다.'});
 try{
  const result=await query("SELECT id,job_data FROM permit_ingest_jobs WHERE status IN ('failed','partial') ORDER BY id DESC LIMIT 30");
  const found=result.rows.find(row=>Array.isArray(row.job_data?.failedWindows)&&row.job_data.failedWindows.length);
  if(!found)return res.status(404).json({error:'DB에 재수집 가능한 실패 구간이 없습니다.'});
  const failed=found.job_data.failedWindows;
  if(failed.length>500)return res.status(400).json({error:'실패 구간이 너무 많습니다.'});
  const retry=failed.filter(w=>/^\d{5}$/.test(String(w.sigunguCd||''))&&/^\d{5}$/.test(String(w.bjdongCd||''))&&permitDate(w.startDate)&&permitDate(w.endDate)&&w.startDate<=w.endDate);
  if(!retry.length)return res.status(400).json({error:'유효한 실패 구간이 없습니다.'});
  permitJob={status:'running',received:0,inserted:0,updated:0,skipped:0,pages:0,completedWindows:0,totalWindows:retry.length,errors:[],failedWindows:[],recoveredFrom:String(found.id),startedAt:new Date().toISOString()};
  const job=permitJob;
  void (async()=>{
   await savePermitJob(job);
   for(const opts of retry){
    const child={status:'running',received:0,inserted:0,updated:0,skipped:0,pages:0,total:0};
    await permitSync(child,opts);
    for(const k of ['received','inserted','updated','skipped','pages'])job[k]+=child[k];
    job.completedWindows++;
    if(child.status!=='completed'){job.errors.push(opts.sigunguCd+'/'+opts.bjdongCd+' '+opts.startDate+'~'+opts.endDate+': '+(child.error||'오류'));job.failedWindows.push(opts);}
    await savePermitJob(job);
   }
   job.status=job.failedWindows.length?(job.failedWindows.length===retry.length?'failed':'partial'):'completed';
   job.finishedAt=new Date().toISOString();
   await savePermitJob(job);
  })().catch(async e=>{job.status='failed';job.error=String(e.message).slice(0,200);job.finishedAt=new Date().toISOString();await savePermitJob(job);});
  res.status(202).json({job,sourceJobId:String(found.id)});
 }catch(e){res.status(500).json({error:'저장된 실패 구간 조회 실패: '+e.message});}
});

app.post('/api/admin/permits/retry',loadUser,requireAdminRole,(req,res)=>{
 if(!process.env.ARCH_HUB_SERVICE_KEY)return res.status(400).json({error:'ARCH_HUB_SERVICE_KEY 미설정'});
 if(!permitJob||permitJob.status==='running')return res.status(409).json({error:'재시도 가능한 완료 작업이 없습니다.'});
 const failed=Array.isArray(permitJob.failedWindows)?permitJob.failedWindows:[];
 if(!failed.length)return res.status(400).json({error:'재시도할 실패 구간이 없습니다.'});
 if(failed.length>500)return res.status(400).json({error:'실패 구간이 너무 많습니다.'});
 const retry=failed.map(w=>({...w}));
 permitJob={status:'running',received:0,inserted:0,updated:0,skipped:0,pages:0,completedWindows:0,totalWindows:retry.length,errors:[],failedWindows:[],startedAt:new Date().toISOString(),retry:true};
 const job=permitJob;
 void (async()=>{await savePermitJob(job);
  for(const opts of retry){
   const child={status:'running',received:0,inserted:0,updated:0,skipped:0,pages:0,total:0};
   await permitSync(child,opts);
   for(const k of ['received','inserted','updated','skipped','pages'])job[k]+=child[k];
   job.completedWindows++;
   await savePermitJob(job);
   if(child.status!=='completed'){job.errors.push(opts.sigunguCd+'/'+opts.bjdongCd+' '+opts.startDate+'~'+opts.endDate+': '+(child.error||'오류'));job.failedWindows.push(opts);}
  }
  job.status=job.failedWindows.length?(job.failedWindows.length===retry.length?'failed':'partial'):'completed';
  job.finishedAt=new Date().toISOString();await savePermitJob(job);
 })().catch(e=>{job.status='failed';job.error=String(e.message).slice(0,200);job.finishedAt=new Date().toISOString();});
 res.status(202).json({job});
});


app.post('/api/admin/permits/windowed',loadUser,requireAdminRole,(req,res)=>{
 if(!process.env.ARCH_HUB_SERVICE_KEY)return res.status(400).json({error:'ARCH_HUB_SERVICE_KEY 미설정'});
 if(permitJob?.status==='running')return res.status(409).json({error:'이미 수집 중입니다.'});
 const {regions,startDate,endDate}=req.body||{};
 if(!Array.isArray(regions)||regions.length<1||regions.length>20)return res.status(400).json({error:'지역은 1~20개까지 지정하세요.'});
 const unique=[...new Map(regions.map(r=>({sigunguCd:String(r?.sigunguCd||''),bjdongCd:String(r?.bjdongCd||'')})).map(r=>[r.sigunguCd+':'+r.bjdongCd,r])).values()];
 if(unique.some(r=>!/^\d{5}$/.test(r.sigunguCd)||!/^\d{5}$/.test(r.bjdongCd)))return res.status(400).json({error:'지역코드는 5자리 숫자여야 합니다.'});
 if(!permitDate(startDate)||!permitDate(endDate)||startDate>endDate)return res.status(400).json({error:'날짜는 YYYYMMDD 형식이어야 합니다.'});
 const start=Date.parse(permitDate(startDate)),end=Date.parse(permitDate(endDate));
 if(end-start>365*86400000)return res.status(400).json({error:'한 번에 최대 1년까지만 조회할 수 있습니다.'});
 const windows=[];
 for(let from=start;from<=end;from+=30*86400000){
  const to=Math.min(from+29*86400000,end);
  const compact=t=>new Date(t).toISOString().slice(0,10).replace(/-/g,'');
  windows.push({startDate:compact(from),endDate:compact(to)});
 }
 permitJob={status:'running',received:0,inserted:0,updated:0,skipped:0,pages:0,completedWindows:0,totalWindows:windows.length*unique.length,errors:[],failedWindows:[],startedAt:new Date().toISOString()};
 const job=permitJob;
 void (async()=>{await savePermitJob(job);
  for(const region of unique)for(const window of windows){
   const child={status:'running',received:0,inserted:0,updated:0,skipped:0,pages:0,total:0};
   await permitSync(child,{...region,...window});
   for(const k of ['received','inserted','updated','skipped','pages'])job[k]+=child[k];
   job.completedWindows++;
   await savePermitJob(job);
   if(child.status!=='completed'){job.errors.push(region.sigunguCd+'/'+region.bjdongCd+' '+window.startDate+'~'+window.endDate+': '+(child.error||'오류'));job.failedWindows.push({...region,...window});}
  }
  job.status=job.errors.length?(job.errors.length===job.totalWindows?'failed':'partial'):'completed';
  job.finishedAt=new Date().toISOString();await savePermitJob(job);
 })().catch(e=>{job.status='failed';job.error=String(e.message).slice(0,200);job.finishedAt=new Date().toISOString();});
 res.status(202).json({job});
});


app.post('/api/admin/permits/batch',loadUser,requireAdminRole,(req,res)=>{
 if(!process.env.ARCH_HUB_SERVICE_KEY)return res.status(400).json({error:'ARCH_HUB_SERVICE_KEY 미설정'});
 if(permitJob?.status==='running')return res.status(409).json({error:'이미 수집 중입니다.'});
 const {regions,startDate,endDate}=req.body||{};
 if(!Array.isArray(regions)||regions.length<1||regions.length>20)return res.status(400).json({error:'지역은 한 번에 1~20개까지 지정할 수 있습니다.'});
 const cleaned=regions.map(r=>({sigunguCd:String(r?.sigunguCd||''),bjdongCd:String(r?.bjdongCd||'')}));
 if(cleaned.some(r=>!/^\d{5}$/.test(r.sigunguCd)||!/^\d{5}$/.test(r.bjdongCd)))return res.status(400).json({error:'지역코드는 각각 5자리 숫자여야 합니다.'});
 if(!permitDate(startDate)||!permitDate(endDate)||startDate>endDate)return res.status(400).json({error:'유효한 YYYYMMDD 기간을 지정하세요.'});
 const days=(Date.parse(permitDate(endDate))-Date.parse(permitDate(startDate)))/86400000;
 if(days>29)return res.status(400).json({error:'한 번에 최대 30일까지만 수집할 수 있습니다.'});
 const unique=[...new Map(cleaned.map(r=>[r.sigunguCd+':'+r.bjdongCd,r])).values()];
 permitJob={status:'running',received:0,inserted:0,updated:0,skipped:0,pages:0,total:0,completedRegions:0,regionCount:unique.length,errors:[],startedAt:new Date().toISOString()};
 void (async()=>{
  const aggregate=permitJob;
  await savePermitJob(aggregate);
  for(const region of unique){
   const child={status:'running',received:0,inserted:0,updated:0,skipped:0,pages:0,total:0};
   await permitSync(child,{...region,startDate,endDate});
   for(const key of ['received','inserted','updated','skipped','pages'])aggregate[key]+=child[key];
   aggregate.completedRegions++;
   await savePermitJob(aggregate);
   if(child.status!=='completed')aggregate.errors.push(region.sigunguCd+'-'+region.bjdongCd+': '+(child.error||'수집 실패'));
  }
  aggregate.status=aggregate.errors.length?(aggregate.completedRegions===aggregate.errors.length?'failed':'partial'):'completed';
  aggregate.finishedAt=new Date().toISOString();await savePermitJob(aggregate);
 })().catch(e=>{permitJob.status='failed';permitJob.error=String(e.message).slice(0,200);permitJob.finishedAt=new Date().toISOString();});
 res.status(202).json({job:permitJob});
});


registerDataReadinessRoute(app,{query,loadUser,requireAdminRole,provinces});
registerSourceRecordRoute(app,{query,loadUser});

// 관리자 전용 연락처 확보율과 현장별 담당자 목록
app.get('/api/admin/contacts/coverage', loadUser, requireAdminRole, async (req,res) => {
  try {
    const summary = await query(`SELECT COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM project_contacts c WHERE c.project_id=p.id AND c.role='client'))::int AS client_org,
      COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM project_contacts c WHERE c.project_id=p.id AND c.role='client' AND c.phone IS NOT NULL))::int AS client_phone,
      COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM project_contacts c WHERE c.project_id=p.id AND c.role='client' AND c.email IS NOT NULL))::int AS client_email,
      COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM project_contacts c WHERE c.project_id=p.id AND c.role='designer'))::int AS designer,
      COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM project_contacts c WHERE c.project_id=p.id AND c.role='supervisor'))::int AS supervisor,
      COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM project_contacts c WHERE c.project_id=p.id AND c.role='contractor'))::int AS contractor
      FROM projects p WHERE p.source='g2b_bid'`);
    const contacts = await query(`SELECT p.id AS project_id,p.name AS project_name,c.role,c.organization,c.department,c.person_name,c.phone,c.email,c.source,c.source_url
      FROM project_contacts c JOIN projects p ON p.id=c.project_id WHERE p.source='g2b_bid'
      ORDER BY c.updated_at DESC LIMIT 100`);
    res.json({summary:summary.rows[0],contacts:contacts.rows});
  } catch(e) {res.status(500).json({error:e.message});}
});
app.get("/api/dashboard", async (req, res) => {
  try {
    const total = await query("SELECT COUNT(*)::int AS n FROM projects");
    const byStage = await query("SELECT stage, COUNT(*)::int AS n FROM projects GROUP BY stage");
    const recent = await query("SELECT * FROM projects ORDER BY updated_at DESC LIMIT 6");
    const favorites = await query("SELECT COUNT(*)::int AS n FROM favorites WHERE user_key=$1", [String(req.user.id)]);
    res.json({ total: total.rows[0].n, byStage: byStage.rows, recent: recent.rows, favorites: favorites.rows[0].n, demo: process.env.DATA_SOURCE_MODE === "demo" });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 회원 화면: 프로젝트명 우선 검색, 연락처 확보 여부 및 공종 필터
app.get("/api/projects", async (req, res) => {
  try {
    const { q = "", region = "", stage = "", type = "", contact = "", dateField = "event", from = "", to = "", page = "1", limit = "30" } = req.query;
    const p = Math.max(1, Number(page) || 1), l = Math.min(100, Math.max(1, Number(limit) || 30));
    let opportunity;try{opportunity=opportunityOptions(req.query);}catch(e){return res.status(400).json({error:e.message});}
    const params = [], where = [];
    function add(v, sql) { where.push(sql.replace(/\?/g, () => { params.push(v); return `$${params.length}`; })); }
    const rawKeyword = String(q).trim().slice(0,120);
    const keywordStage = ({심의:"REVIEW",환경평가:"REVIEW",환경영향평가:"REVIEW",공람:"REVIEW",인허가:"PERMIT",허가:"PERMIT",착공:"STARTED",준공:"COMPLETED",사용승인:"COMPLETED",입찰:"BID"})[rawKeyword];
    const selectedStage = String(stage || keywordStage || "");
    if(selectedStage && !STAGES.includes(selectedStage))return res.status(400).json({error:"잘못된 진행 단계입니다."});
    const keyword = keywordStage ? "" : rawKeyword;
    if (keyword) add(`%${keyword}%`, "(EXISTS (SELECT 1 FROM project_party_evidence pe WHERE pe.project_id=p.id AND pe.organization ILIKE ?) OR p.name ILIKE ? OR p.address ILIKE ? OR p.owner ILIKE ? OR p.designer ILIKE ? OR p.contractor ILIKE ? OR EXISTS (SELECT 1 FROM project_group_contacts gc WHERE gc.group_id=p.project_group_id AND (gc.organization ILIKE ? OR gc.person_name ILIKE ?)) OR EXISTS (SELECT 1 FROM project_contacts pc WHERE pc.project_id=p.id AND (pc.organization ILIKE ? OR pc.person_name ILIKE ?)))");
    if (region) {const names=regionAliases(String(region).slice(0,60));params.push(names.map(x=>`%${x}%`));where.push(`p.region ILIKE ANY($${params.length}::text[])`);}
    if (selectedStage) add(selectedStage, "p.stage = ?");
    if (type) add(`%${String(type).slice(0,80)}%`, "p.building_type ILIKE ?");
    if (contact === 'any') where.push("(EXISTS (SELECT 1 FROM project_contacts pc WHERE pc.project_id=p.id) OR EXISTS(SELECT 1 FROM project_party_evidence pe WHERE pe.project_id=p.id) OR EXISTS(SELECT 1 FROM project_group_contacts gc WHERE gc.group_id=p.project_group_id))");
    if (['investor','client','designer','supervisor','contractor','owner','developer','applicant','operator'].includes(contact)) add(contact, "(EXISTS (SELECT 1 FROM project_contacts pc WHERE pc.project_id=p.id AND pc.role=?) OR EXISTS(SELECT 1 FROM project_party_evidence pe WHERE pe.project_id=p.id AND pe.role=?) OR EXISTS(SELECT 1 FROM project_group_contacts gc WHERE gc.group_id=p.project_group_id AND gc.role=?))");
    if(opportunity.minArea!==null){params.push(opportunity.minArea);where.push(opportunity.includeUnknownArea?`(p.area_sqm >= $${params.length} OR p.area_sqm IS NULL OR p.area_sqm<=0)`:`p.area_sqm >= $${params.length}`);}
    if(opportunity.phase==='early')where.push("p.stage IN ('REVIEW','PERMIT')");
    where.push(SALES_WINDOW_SQL);
    const dateColumn = dateField === "collected" ? "p.created_at::date" : "CASE WHEN p.stage = 'PERMIT' THEN p.permit_date WHEN p.stage = 'STARTED' THEN p.start_date WHEN p.stage = 'BID' THEN p.source_updated_at WHEN p.stage = 'COMPLETED' THEN p.completion_date ELSE COALESCE(p.permit_date,p.start_date,p.source_updated_at) END";
    for (const [value,op] of [[from,">="],[to,"<="]]) {
      if (!value) continue;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value)) || !Number.isFinite(Date.parse(String(value)))) return res.status(400).json({error:"날짜 형식은 YYYY-MM-DD이어야 합니다."});
      add(String(value), `(${dateColumn}) ${op} ?::date`);
    }
    if(from && to && from>to)return res.status(400).json({error:"시작일이 종료일보다 늦습니다."});
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const scope=searchScope(clause);
    const count = await query(scope+` SELECT COUNT(*)::int AS n FROM unified_matches`, params);
    const rows = await query(scope+` SELECT p.*,
      CASE WHEN p.source='g2b_bid' THEN COALESCE((SELECT g.title FROM unified_group_roots g WHERE g.id=p.project_group_id LIMIT 1),p.name) ELSE p.name END AS name,
      us.member_count,us.notice_count,us.trade_count,us.latest_update AS updated_at,
      (SELECT BOOL_OR(is_current) FROM review_extracted_projects rp WHERE rp.project_id=p.id) AS review_source_current,
      (SELECT decision_result FROM architectural_review_details ar WHERE ar.project_id=p.id) AS architectural_review_result,
      (SELECT organization FROM project_party_evidence pe WHERE pe.project_id IN (SELECT project_id FROM unified_identity WHERE canonical_id=row_identity.canonical_id) AND pe.role='owner' ORDER BY observed_at DESC,id DESC LIMIT 1) AS owner_evidence,
      (SELECT organization FROM project_party_evidence pe WHERE pe.project_id IN (SELECT project_id FROM unified_identity WHERE canonical_id=row_identity.canonical_id) AND pe.role='applicant' ORDER BY observed_at DESC,id DESC LIMIT 1) AS applicant_evidence,
      (SELECT organization FROM project_party_evidence pe WHERE pe.project_id IN (SELECT project_id FROM unified_identity WHERE canonical_id=row_identity.canonical_id) AND pe.role='developer' ORDER BY observed_at DESC,id DESC LIMIT 1) AS developer_evidence,
      (SELECT COUNT(*)::int FROM project_party_evidence pe WHERE pe.project_id IN (SELECT project_id FROM unified_identity WHERE canonical_id=row_identity.canonical_id)) AS party_count,
      (SELECT COUNT(*)::int FROM unified_contacts pc WHERE pc.canonical_id=row_identity.canonical_id) AS contact_count,
      EXISTS(SELECT 1 FROM unified_contacts pc WHERE pc.canonical_id=row_identity.canonical_id AND pc.phone IS NOT NULL AND pc.phone<>'') AS has_phone,
      EXISTS(SELECT 1 FROM unified_contacts pc WHERE pc.canonical_id=row_identity.canonical_id AND pc.email IS NOT NULL AND pc.email<>'') AS has_email
      FROM projects p JOIN unified_identity row_identity ON row_identity.project_id=p.id JOIN unified_stats us ON us.canonical_id=row_identity.canonical_id WHERE p.id IN (SELECT project_id FROM unified_matches)
      ORDER BY ${opportunity.sort==='recent'?'us.latest_update DESC':opportunityOrder(opportunity.sort)}, CASE WHEN $${params.length+1}::text <> '' AND p.name ILIKE $${params.length+2} THEN 0 ELSE 1 END,
        us.latest_update DESC,p.id DESC LIMIT $${params.length+3} OFFSET $${params.length+4}`,
      [...params, keyword, `${keyword}%`, l, (p-1)*l]);
    let coverage=null;
    if(!count.rows[0].n){
      const counts=await query("SELECT stage,COUNT(*)::int AS n FROM projects GROUP BY stage");
      coverage=Object.fromEntries(STAGES.map(key=>[key,0]));
      for(const row of counts.rows)coverage[row.stage]=row.n;
    }
    res.json({rows:rows.rows,total:count.rows[0].n,page:p,pages:Math.ceil(count.rows[0].n/l),selectedStage,coverage});
  } catch(e) {res.status(500).json({error:e.message});}
});

app.get('/api/contacts/summary', async (req,res) => {
  try {
    const r=await query(`SELECT COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE EXISTS(SELECT 1 FROM project_contacts c WHERE c.project_id=p.id AND c.role='client'))::int AS client,
      COUNT(*) FILTER (WHERE EXISTS(SELECT 1 FROM project_contacts c WHERE c.project_id=p.id AND c.role='designer'))::int AS designer,
      COUNT(*) FILTER (WHERE EXISTS(SELECT 1 FROM project_contacts c WHERE c.project_id=p.id AND c.role='supervisor'))::int AS supervisor,
      COUNT(*) FILTER (WHERE EXISTS(SELECT 1 FROM project_contacts c WHERE c.project_id=p.id AND c.role='contractor'))::int AS contractor,
      COUNT(*) FILTER (WHERE EXISTS(SELECT 1 FROM project_contacts c WHERE c.project_id=p.id AND c.phone IS NOT NULL AND c.phone<>''))::int AS phone,
      COUNT(*) FILTER (WHERE EXISTS(SELECT 1 FROM project_contacts c WHERE c.project_id=p.id AND c.email IS NOT NULL AND c.email<>''))::int AS email
      FROM projects p WHERE p.source='g2b_bid'`);
    res.json(r.rows[0]);
  } catch(e){res.status(500).json({error:e.message});}
});

app.get('/api/project-groups', async(req,res)=>{
 try{
  const q=String(req.query.q||'').slice(0,120), region=String(req.query.region||'').slice(0,80);
  const trade=String(req.query.trade||'').slice(0,60);
  const page=Math.max(1,parseInt(req.query.page,10)||1);
  const limit=24;
  const where=['1=1'],args=[];
  if(q){args.push('%'+q+'%');where.push(`(g.title ILIKE $${args.length} OR g.owner ILIKE $${args.length})`);}
  if(region){args.push(regionAliases(region).map(x=>'%'+x+'%'));where.push(`g.region ILIKE ANY($${args.length}::text[])`);}
  if(trade){args.push('%'+trade+'%');where.push(`EXISTS(SELECT 1 FROM projects p WHERE p.project_group_id=g.id AND p.building_type ILIKE $${args.length})`);}
  const clause=where.join(' AND ');
  const total=await query(`SELECT COUNT(*)::int AS n FROM project_groups g WHERE ${clause}`,args);
  const rows=await query(`SELECT g.id,g.title,g.owner,g.region,g.location,
    COUNT(DISTINCT p.id)::int AS notice_count,
    COUNT(DISTINCT p.building_type)::int AS trade_count,
    COUNT(DISTINCT c.id)::int AS contact_count,
    MAX(p.updated_at) AS latest_notice
    FROM project_groups g JOIN projects p ON p.project_group_id=g.id
    LEFT JOIN project_contacts c ON c.project_id=p.id
    WHERE ${clause}
    GROUP BY g.id ORDER BY notice_count DESC,latest_notice DESC
    LIMIT $${args.length+1} OFFSET $${args.length+2}`,[...args,limit,(page-1)*limit]);
  res.json({rows:rows.rows,total:total.rows[0].n,page,pages:Math.ceil(total.rows[0].n/limit)});
 }catch(e){res.status(500).json({error:e.message});}
});
app.get('/api/project-groups/:id',async(req,res)=>{
 try{
  if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'잘못된 프로젝트 번호'});
  const g=await query('SELECT * FROM project_groups WHERE id=$1',[req.params.id]);
  if(!g.rowCount)return res.status(404).json({error:'프로젝트를 찾을 수 없습니다.'});
  const notices=await query(`SELECT p.id,p.external_id,p.source,p.name AS notice_title,p.building_type,p.stage,p.estimated_cost,p.source_url,p.owner,p.address,
    COALESCE(json_agg(json_build_object('role',c.role,'organization',c.organization,'department',c.department,'person_name',c.person_name,'phone',c.phone,'email',c.email,'source',c.source,'source_url',c.source_url,'verified_at',c.verified_at,'updated_at',c.updated_at)) FILTER (WHERE c.id IS NOT NULL),'[]'::json) AS contacts
    FROM projects p LEFT JOIN project_contacts c ON c.project_id=p.id
    WHERE p.project_group_id=$1 GROUP BY p.id ORDER BY p.updated_at DESC`,[req.params.id]);
  const contacts=await query('SELECT role,organization,department,person_name,phone,email,source,source_url,verified_at,updated_at FROM project_group_contacts WHERE group_id=$1 ORDER BY role,updated_at DESC',[req.params.id]);
  res.json({...g.rows[0],notices:notices.rows,contacts:contacts.rows});
 }catch(e){res.status(500).json({error:e.message});}
});
app.get('/api/admin/project-groups/unification',loadUser,requireAdminRole,async(req,res)=>{try{res.json(await unificationSummary(query));}catch(e){res.status(500).json({error:e.message});}});
// Read-only monitoring: does not regroup or mutate existing notices.
app.get('/api/admin/project-groups/health',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const summary=await query(`SELECT
    (SELECT COUNT(*)::int FROM projects WHERE source='g2b_bid') AS total_notices,
    (SELECT COUNT(*)::int FROM project_groups) AS total_groups,
    (SELECT COUNT(*)::int FROM projects WHERE source='g2b_bid' AND project_group_id IS NOT NULL) AS linked_notices,
    (SELECT COUNT(*)::int FROM projects WHERE source='g2b_bid' AND project_group_id IS NULL) AS unlinked_notices,
    (SELECT COUNT(*)::int FROM project_groups g WHERE EXISTS(SELECT 1 FROM projects p WHERE p.project_group_id=g.id)) AS active_groups`);
  const recent=await query(`SELECT id,name,owner,region,address,updated_at
    FROM projects WHERE source='g2b_bid' AND project_group_id IS NULL
    ORDER BY updated_at DESC NULLS LAST,id DESC LIMIT 40`);
  const candidates=recent.rows.map(p=>{
    const identity=projectGroupIdentity({...p,source:'g2b_bid'});
    return {id:p.id,name:p.name,owner:p.owner,region:p.region,updated_at:p.updated_at,
      matchable:!!identity,reason:identity?'통합 규칙 충족 (아직 연결되지 않음)':'보수적 매칭 기준 미충족'};
  });
  res.json({summary:summary.rows[0],recent_unlinked:candidates,
    note:'통합 기준은 공고명 말미 공종, 발주처, 지역 및 위치 일치입니다. 이 화면은 읽기 전용입니다.'});
 }catch(e){res.status(500).json({error:e.message});}
});

// Preview matching decisions without writing any data.
app.get('/api/admin/project-groups/preview',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const limit=Math.min(100,Math.max(1,Number.parseInt(req.query.limit,10)||40));
  const cursor=Math.max(0,Number.parseInt(req.query.cursor,10)||0);
  const r=await query(`SELECT id,source,name,owner,address,region
    FROM projects WHERE source='g2b_bid' AND project_group_id IS NULL AND id>$1
    ORDER BY id LIMIT $2`,[cursor,limit]);
  const identities=r.rows.map(p=>({p,identity:projectGroupIdentity(p)}));
  const keys=[...new Set(identities.filter(x=>x.identity).map(x=>x.identity.key))];
  const found=keys.length?await query('SELECT id,group_key,title FROM project_groups WHERE group_key=ANY($1::text[])',[keys]):{rows:[]};
  const existing=new Map(found.rows.map(g=>[g.group_key,g]));
  const occurrences=new Map();
  for(const {identity} of identities){if(identity)occurrences.set(identity.key,(occurrences.get(identity.key)||0)+1);}
  const rows=identities.map(({p,identity})=>{
    const group=identity?existing.get(identity.key):null;
    return {id:p.id,notice_name:p.name,owner:p.owner,region:p.region,
      proposed_group_name:identity?.title||null,existing_group_id:group?.id||null,
      status:!identity?'manual_review':group?'existing_group':occurrences.get(identity.key)>1?'new_group_candidate':'unmatched_candidate',
      explanation:!identity?'명칭·공종·발주처·위치 등 필수 기준 미충족':group?'동일 식별키를 가진 기존 그룹 존재':'기존 그룹 없음: 자동 병합 전 검토 필요'};
  });
  res.json({rows,processed:rows.length,next_cursor:r.rows.length?r.rows[r.rows.length-1].id:cursor,done:r.rows.length<limit,read_only:true,
    warning:'이 미리보기는 DB를 변경하지 않습니다. 같은 페이지에 없는 공고는 후보 집계에 포함되지 않습니다.'});
 }catch(e){res.status(500).json({error:e.message});}
});

// Explicit admin approval: only a strict identity-key match to an existing group is accepted.
app.post('/api/admin/project-groups/approve',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const noticeId=Number(req.body?.notice_id),groupId=Number(req.body?.group_id);
  if(!Number.isSafeInteger(noticeId)||noticeId<=0||!Number.isSafeInteger(groupId)||groupId<=0)
    return res.status(400).json({error:'유효한 공고 ID와 프로젝트 ID가 필요합니다.'});
  const p=await query('SELECT id,source,name,owner,address,region,project_group_id FROM projects WHERE id=$1',[noticeId]);
  if(!p.rowCount)return res.status(404).json({error:'공고를 찾을 수 없습니다.'});
  if(p.rows[0].project_group_id!==null)return res.status(409).json({error:'이미 연결된 공고입니다. 변경하지 않았습니다.'});
  const identity=projectGroupIdentity(p.rows[0]);
  if(!identity)return res.status(422).json({error:'엄격한 자동 매칭 기준을 충족하지 않습니다. 연결하지 않았습니다.'});
  const updated=await query(`UPDATE projects AS p SET project_group_id=g.id
    FROM project_groups AS g
    WHERE p.id=$1 AND p.source='g2b_bid' AND p.project_group_id IS NULL
      AND g.id=$2 AND g.group_key=$3
    RETURNING p.id,p.project_group_id`,[noticeId,groupId,identity.key]);
  if(!updated.rowCount)return res.status(409).json({error:'그룹 식별키 불일치 또는 다른 관리자가 먼저 변경했습니다. 다시 조회하세요.'});
  console.info('Project group approved', {noticeId,groupId,adminId:req.user?.id});
  res.json({ok:true,notice_id:noticeId,group_id:groupId});
 }catch(e){res.status(500).json({error:e.message});}
});

// Store only attributable, manually reviewed public organization details.
app.post('/api/admin/project-groups/:id/contacts',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const groupId=Number(req.params.id);
  if(!Number.isSafeInteger(groupId)||groupId<=0)return res.status(400).json({error:'잘못된 프로젝트 ID'});
  const role=String(req.body?.role||'').trim();
  const organization=String(req.body?.organization||'').trim().slice(0,200);
  const department=String(req.body?.department||'').trim().slice(0,120)||null;
  const personName=String(req.body?.person_name||'').trim().slice(0,100)||null;
  const phone=String(req.body?.phone||'').trim().slice(0,80)||null;
  const email=String(req.body?.email||'').trim().slice(0,200)||null;
  const sourceUrl=String(req.body?.source_url||'').trim().slice(0,1000);
  if(!['investor','client','owner','developer','applicant','designer','supervisor','contractor','operator'].includes(role)||!organization)
    return res.status(400).json({error:'참여기관 유형과 기관명은 필수입니다.'});
  let url;
  try{url=new URL(sourceUrl);}catch{return res.status(400).json({error:'근거가 되는 공개자료 URL을 입력하세요.'});}
  if(!['http:','https:'].includes(url.protocol)||!url.hostname.includes('.'))
    return res.status(400).json({error:'HTTP(S) 공개자료 URL만 허용됩니다.'});
  if(email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    return res.status(400).json({error:'이메일 형식을 확인하세요.'});
  const g=await query('SELECT id FROM project_groups WHERE id=$1',[groupId]);
  if(!g.rowCount)return res.status(404).json({error:'프로젝트를 찾을 수 없습니다.'});
  const result=await query(`INSERT INTO project_group_contacts
    (group_id,role,organization,department,person_name,phone,email,source,source_url)
    VALUES($1,$2,$3,$4,$5,$6,$7,'manual_public',$8)
    ON CONFLICT(group_id,role,organization,source) DO UPDATE SET
      department=EXCLUDED.department,person_name=EXCLUDED.person_name,
      phone=EXCLUDED.phone,email=EXCLUDED.email,source_url=EXCLUDED.source_url,
      verified_at=NULL,updated_at=NOW()
    RETURNING id,group_id,role,organization,source,source_url,verified_at`,
    [groupId,role,organization,department,personName,phone,email,url.href]);
  res.status(201).json({ok:true,contact:result.rows[0],note:'출처 URL이 등록되었습니다. 실제 내용의 검증 완료를 의미하지 않습니다.'});
 }catch(e){res.status(500).json({error:e.message});}
});

app.post('/api/admin/project-groups/backfill',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const limit=Math.min(500,Math.max(1,parseInt(req.body?.limit,10)||200));
  const cursor=Math.max(0,parseInt(req.body?.cursor,10)||0);
  const r=await query(`SELECT id,source,name,owner,address,region FROM projects
    WHERE source='g2b_bid' AND id>$1 ORDER BY id LIMIT $2`,[cursor,limit]);
  let linked=0,unmatched=0,errors=0;
  for(const p of r.rows){try{if(await linkProjectGroup(p))linked++;else unmatched++;}catch(e){errors++;console.warn('Group backfill:',p.id,e.message);}}
  res.json({processed:r.rows.length,linked,unmatched,errors,nextCursor:r.rows.length?r.rows[r.rows.length-1].id:cursor,done:r.rows.length<limit});
 }catch(e){res.status(500).json({error:e.message});}
});

app.get('/api/admin/organization-directory',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const states=await query('SELECT source,last_attempt_at,last_success_at,next_due_at,last_error,record_count FROM directory_sync_state ORDER BY source');
  const name=String(req.query.q||'').trim();let rows=[];
  if(name.length>=2){const r=await query('SELECT id,source,organization,address,registration_no,phone,data_date,source_url,registration_status FROM organization_directory WHERE is_current=TRUE AND organization ILIKE $1 ORDER BY organization,address LIMIT 30',['%'+name.slice(0,100)+'%']);rows=r.rows;}
  res.json({sources:directorySources,states:states.rows,rows,coverage:coverageSummary(states.rows),architectMode:process.env.ARCHITECT_DIRECTORY_KEY?'api':'public_download',developerConfigured:!!process.env.DEVELOPER_DIRECTORY_KEY});
 }catch{res.status(500).json({error:'업체 명부 상태 조회 실패'});}
});
app.post('/api/admin/party-contact-decisions',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const evidenceId=Number(req.body?.evidence_id),directoryId=Number(req.body?.directory_id),decision=String(req.body?.decision||''),reason=String(req.body?.reason||'').trim();
  if(!Number.isSafeInteger(evidenceId)||evidenceId<1||!Number.isSafeInteger(directoryId)||directoryId<1||!['confirmed','rejected'].includes(decision)||reason.length<10||reason.length>1000)return res.status(400).json({error:'업체 근거 ID·명부 ID·확인/제외 구분과 판단 근거(10자 이상)가 필요합니다.'});
  const r=await query(`INSERT INTO party_contact_decisions(evidence_id,directory_id,decision,reason,reviewed_by)
   SELECT e.id,d.id,$3,$4,$5 FROM project_party_evidence e,organization_directory d WHERE e.id=$1 AND d.id=$2 RETURNING id`,[evidenceId,directoryId,decision,reason,req.user.id]);
  if(!r.rowCount)return res.status(404).json({error:'해당 참여업체 근거 또는 업체 명부 기록이 없습니다.'});res.json({ok:true,id:r.rows[0].id});
 }catch{res.status(500).json({error:'업체 연락처 확인 기록 저장 실패'});}
});
app.get('/api/admin/early-projects',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const projects=await query(`SELECT p.id,p.name,p.address,p.source,p.source_updated_at,l.permit_id FROM projects p LEFT JOIN project_phase_links l ON l.early_id=p.id WHERE p.source IN ('public_review','environment_review','seoul_review','document_review') ORDER BY p.updated_at DESC LIMIT 50`);
  const documents=await query('SELECT * FROM early_source_documents ORDER BY last_checked_at DESC NULLS LAST LIMIT 20');
  res.json({projects:projects.rows,documents:documents.rows});
 }catch{res.status(500).json({error:'초기 사업 수집 현황 조회 실패'});}
});
app.post('/api/admin/projects/:id/party-evidence',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:'유효한 현장 ID가 필요합니다.'});
  let e;try{e=normalizeEvidence(req.body||{});}catch(err){return res.status(400).json({error:err.message});}
  const p=await query('SELECT id FROM projects WHERE id=$1',[id]);if(!p.rowCount)return res.status(404).json({error:'현장 없음'});
  const evidenceId=await insertEvidence(query,id,e,'admin:'+req.user.id);res.json({ok:true,id:evidenceId,duplicate:!evidenceId});
 }catch{res.status(500).json({error:'참여업체 근거 저장 실패'});}
});
app.post('/api/admin/early-projects/link',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const early=Number(req.body?.early_id),permit=Number(req.body?.permit_id),reason=String(req.body?.reason||'').trim();
  if(!Number.isSafeInteger(early)||!Number.isSafeInteger(permit)||early<1||permit<1||early===permit||reason.length<10||reason.length>1000)return res.status(400).json({error:'심의/인허가 현장 ID와 같은 사업으로 판단한 근거(10~1000자)가 필요합니다.'});
  const linked=await query(`INSERT INTO project_phase_links(early_id,permit_id,reason,reviewed_by)
   SELECT a.id,b.id,$3,$4 FROM projects a,projects b WHERE a.id=$1 AND (a.source='public_review' OR a.source='environment_review' OR a.source='seoul_review' OR a.source='document_review') AND b.id=$2 AND b.source='arch_hub_permit'
   ON CONFLICT(early_id) DO NOTHING RETURNING early_id`,[early,permit,reason,req.user.id]);
  if(!linked.rowCount)return res.status(409).json({error:'출처 유형이 다르거나 이미 연결되었습니다. 원문과 기존 연결을 확인하세요.'});
  res.json({ok:true});
 }catch{res.status(500).json({error:'프로젝트 단계 연결 실패'});}
});
app.get("/api/projects/:id", async (req, res) => {
  try {
    const r = await query("SELECT p.*,CASE WHEN p.source='g2b_bid' THEN COALESCE((SELECT g.title FROM project_groups g WHERE g.id=p.project_group_id),p.name) ELSE p.name END AS name,(SELECT BOOL_OR(is_current) FROM review_extracted_projects rp WHERE rp.project_id=p.id) AS review_source_current FROM projects p WHERE p.id=$1", [req.params.id]);
    if (!r.rowCount) return res.status(404).json({ error: "현장을 찾을 수 없습니다." });
    const f = await query("SELECT id FROM favorites WHERE project_id=$1 AND user_key=$2", [req.params.id, String(req.user.id)]);
    const s = await query("SELECT status,note FROM sales_pipeline WHERE project_id=$1 AND user_key=$2", [req.params.id, String(req.user.id)]);
    const linked=await relatedProjects(query,req.params.id);
    const ids=linked.ids.length?linked.ids:[String(req.params.id)],masterId=linked.canonicalId;
    const awards=await query(`SELECT DISTINCT a.* FROM construction_awards a JOIN projects p ON p.source='g2b_bid' AND p.external_id=a.notice_no||'-'||a.notice_ord WHERE p.id=ANY($1::bigint[]) ORDER BY a.award_date DESC NULLS LAST,a.id DESC LIMIT 100`,[ids]);
    const contacts=await query(`SELECT role,organization,department,person_name,phone,email,source,source_url,verified_at,updated_at FROM project_contacts WHERE project_id=ANY($1::bigint[]) ORDER BY role,updated_at DESC`,[ids]);
    const notices=await query(`SELECT p.id,p.external_id,p.source,p.name AS notice_title,p.building_type,p.stage,p.estimated_cost,p.source_url,p.owner,p.address,
      COALESCE((SELECT json_agg(c ORDER BY c.updated_at DESC) FROM project_contacts c WHERE c.project_id=p.id),'[]'::json) AS contacts
      FROM projects p WHERE p.source='g2b_bid' AND p.id=ANY($1::bigint[]) ORDER BY p.updated_at DESC,p.id DESC`,[ids]);
    const groupContacts=await query(`SELECT c.role,c.organization,c.department,c.person_name,c.phone,c.email,c.source,c.source_url,c.verified_at,c.updated_at
      FROM project_group_contacts c WHERE c.group_id IN (SELECT project_group_id FROM projects WHERE id=ANY($1::bigint[]) AND source='g2b_bid') ORDER BY c.role,c.updated_at DESC`,[ids]);
    const evidence=await query("SELECT pe.*,CASE WHEN pe.origin='hub_construction' THEN EXISTS(SELECT 1 FROM hub_construction_checks h WHERE h.project_id=pe.project_id AND pe.id=ANY(h.current_evidence_ids)) ELSE NULL END AS hub_source_current FROM project_party_evidence pe WHERE pe.project_id=ANY($1::bigint[]) ORDER BY pe.observed_at DESC,pe.id DESC LIMIT 100",[ids]);
    const hubChecks=await query('SELECT project_id,outcome,last_attempt_at,last_success_at,last_error,planned_start,planned_completion,reported_actual_start FROM hub_construction_checks WHERE project_id=ANY($1::bigint[])',[ids]);
    const phases=await query("SELECT id,name,stage,permit_date,start_date,completion_date,source_updated_at,source_url FROM projects WHERE id=ANY($1::bigint[]) AND source IS DISTINCT FROM 'g2b_bid' ORDER BY source_updated_at NULLS LAST,id",[ids]);
    const directory=await directoryMatches(query,evidence.rows);
    const architecture=await query('SELECT a.*,p.source_updated_at AS review_date FROM architectural_review_details a JOIN projects p ON p.id=a.project_id WHERE a.project_id=ANY($1::bigint[])',[ids]);
    const environmental=await query('SELECT e.*,p.source_updated_at AS notice_date FROM environment_review_details e JOIN projects p ON p.id=e.project_id WHERE e.project_id=ANY($1::bigint[])',[ids]);
    const partyContacts=evidence.rows.map(e=>({role:e.role,organization:e.organization,department:e.department,person_name:e.person_name,phone:e.phone,email:e.email,source:e.origin||'공개 원문 근거',source_url:e.source_url,verified_at:null,updated_at:e.observed_at,excerpt:e.excerpt,observed_stage:e.observed_stage}));
    res.json({ ...r.rows[0], contacts: [...contacts.rows,...groupContacts.rows,...partyContacts],relatedNotices:notices.rows,awards:awards.rows,hubConstruction:hubChecks.rows,partyEvidence:evidence.rows,companyDirectory:directory,environmentalReviews:environmental.rows,architecturalReviews:architecture.rows,directoryCoverage:coverageSummary((await query('SELECT source,last_success_at,last_error,record_count FROM directory_sync_state')).rows),phaseProjects:phases.rows,masterProjectId:masterId,favorite: !!f.rowCount, pipeline: s.rows[0] || { status: "NEW", note: "" } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/projects/:id/favorite", async (req, res) => {
  try {
    const exists = await query("SELECT id FROM favorites WHERE project_id=$1 AND user_key=$2", [req.params.id, String(req.user.id)]);
    if (exists.rowCount) await query("DELETE FROM favorites WHERE project_id=$1 AND user_key=$2", [req.params.id, String(req.user.id)]);
    else await query("INSERT INTO favorites(project_id,user_key) VALUES($1,$2) ON CONFLICT DO NOTHING", [req.params.id, String(req.user.id)]);
    res.json({ favorite: !exists.rowCount });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put("/api/projects/:id/pipeline", async (req, res) => {
  try {
    const status = String(req.body.status || "NEW").slice(0, 30);
    const note = String(req.body.note || "").slice(0, 2000);
    await query(`INSERT INTO sales_pipeline(project_id,user_key,status,note) VALUES($1,$2,$3,$4)
      ON CONFLICT(project_id,user_key) DO UPDATE SET status=EXCLUDED.status,note=EXCLUDED.note,updated_at=NOW()`, [req.params.id, String(req.user.id), status, note]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});





app.post('/api/permits/leads/:id/activity',loadUser,async(req,res)=>{
 if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'잘못된 현장 ID'});
 const type=String(req.body?.type||'').trim();
 const detail=String(req.body?.detail||'').trim();
 const nextDate=req.body?.nextContactDate===null||req.body?.nextContactDate===''?null:String(req.body?.nextContactDate||'');
 if(!['CALL','EMAIL','MEETING','NOTE','FOLLOW_UP'].includes(type)||!detail||detail.length>1000)
  return res.status(400).json({error:'활동 유형과 1~1000자 내용을 입력하세요.'});
 if(nextDate!==null&&(!/^\d{4}-\d{2}-\d{2}$/.test(nextDate)||!Number.isFinite(Date.parse(nextDate))||new Date(nextDate).toISOString().slice(0,10)!==nextDate))
  return res.status(400).json({error:'연락 예정일은 YYYY-MM-DD 형식이어야 합니다.'});
 try{
  const project=await query("SELECT id FROM projects WHERE id=$1 AND source='arch_hub_permit'",[req.params.id]);
  if(!project.rows.length)return res.status(404).json({error:'건축허가 현장을 찾을 수 없습니다.'});
  const userKey=String(req.user.id);
  const pipeline=await query("SELECT id FROM sales_pipeline WHERE project_id=$1 AND user_key=$2",[req.params.id,userKey]);
  if(!pipeline.rows.length)return res.status(409).json({error:'먼저 영업 관리에 등록하세요.'});
  const activity=await query(`INSERT INTO sales_activities(project_id,user_key,activity_type,detail)
   VALUES($1,$2,$3,$4) RETURNING id,created_at AS "createdAt"`,[req.params.id,userKey,type,detail]);
  if(nextDate!==null)await query("UPDATE sales_pipeline SET next_contact_date=$3,updated_at=NOW() WHERE project_id=$1 AND user_key=$2",[req.params.id,userKey,nextDate]);
  res.status(201).json({ok:true,activity:activity.rows[0],nextContactDate:nextDate});
 }catch(e){res.status(500).json({error:'영업 활동 기록 실패'});}
});
app.get('/api/permits/leads/:id/activities',loadUser,async(req,res)=>{
 if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'잘못된 현장 ID'});
 try{
  const rows=await query(`SELECT a.id,a.activity_type AS type,a.detail,a.created_at AS "createdAt"
   FROM sales_activities a JOIN projects p ON p.id=a.project_id
   WHERE a.project_id=$1 AND a.user_key=$2 AND p.source='arch_hub_permit'
   ORDER BY a.created_at DESC LIMIT 100`,[req.params.id,String(req.user.id)]);
  res.json({rows:rows.rows});
 }catch(e){res.status(500).json({error:'영업 활동 이력 조회 실패'});}
});




app.patch('/api/permits/leads/:id/priority',loadUser,async(req,res)=>{
 if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'잘못된 현장 ID'});
 const priority=String(req.body?.priority||'').toUpperCase();
 if(!['HIGH','NORMAL','LOW'].includes(priority))return res.status(400).json({error:'중요도는 HIGH, NORMAL, LOW 중 선택하세요.'});
 try{
  const result=await query(`UPDATE sales_pipeline sp SET priority=$3,updated_at=NOW()
   FROM projects p WHERE p.id=sp.project_id AND p.source='arch_hub_permit'
   AND sp.project_id=$1 AND sp.user_key=$2
   RETURNING sp.project_id AS "projectId",sp.priority`,[req.params.id,String(req.user.id),priority]);
  if(!result.rows.length)return res.status(404).json({error:'등록된 영업 현장이 없습니다.'});
  res.json({ok:true,...result.rows[0]});
 }catch(e){res.status(500).json({error:'영업 중요도 변경 실패'});}
});

app.patch('/api/permits/leads/:id/followup',loadUser,async(req,res)=>{
 if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'잘못된 현장 ID'});
 const raw=req.body?.nextContactDate;
 if(raw!==null&&raw!==''&&typeof raw!=='string')return res.status(400).json({error:'날짜를 입력하거나 비워 주세요.'});
 const date=raw||null;
 if(date!==null&&(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date))
  return res.status(400).json({error:'연락 예정일은 YYYY-MM-DD 형식이어야 합니다.'});
 try{
  const updated=await query(`UPDATE sales_pipeline sp SET next_contact_date=$3,updated_at=NOW()
   FROM projects p WHERE p.id=sp.project_id AND p.source='arch_hub_permit'
   AND sp.project_id=$1 AND sp.user_key=$2
   RETURNING sp.project_id AS "projectId",sp.next_contact_date AS "nextContactDate"`,
   [req.params.id,String(req.user.id),date]);
  if(!updated.rows.length)return res.status(404).json({error:'등록된 영업 현장이 없습니다.'});
  res.json({ok:true,...updated.rows[0]});
 }catch(e){res.status(500).json({error:'연락 예정일 변경 실패'});}
});













app.get('/api/admin/permits/team-scorecard',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const days=Number.parseInt(req.query.days,10)||30;
  if(![7,30,90].includes(days))return res.status(400).json({error:'기간은 7, 30, 90일 중 선택하세요.'});
  const result=await query(`WITH assigned AS (
   SELECT sp.user_key,
    COUNT(*)::int AS "assignedLeads",
    COUNT(*) FILTER (WHERE sp.status NOT IN ('WON','LOST'))::int AS "activeLeads",
    COUNT(*) FILTER (WHERE sp.status NOT IN ('WON','LOST') AND sp.next_contact_date<(NOW() AT TIME ZONE 'Asia/Seoul')::date)::int AS overdue
   FROM sales_pipeline sp JOIN projects p ON p.id=sp.project_id
   WHERE p.source='arch_hub_permit' GROUP BY sp.user_key
  ), activities AS (
   SELECT a.user_key,COUNT(*)::int AS "activityCount",COUNT(DISTINCT a.project_id)::int AS "projectsTouched"
   FROM sales_activities a JOIN projects p ON p.id=a.project_id
   WHERE p.source='arch_hub_permit' AND a.created_at>=NOW()-($1::int*INTERVAL '1 day')
   GROUP BY a.user_key
  ), outcomes AS (
   SELECT h.user_key,
    COUNT(*) FILTER (WHERE h.to_status='PROPOSAL' AND h.from_status IS DISTINCT FROM h.to_status)::int AS "proposalEntries",
    COUNT(*) FILTER (WHERE h.to_status='WON' AND h.from_status IS DISTINCT FROM h.to_status)::int AS "wonEntries",
    COUNT(DISTINCT h.project_id) FILTER (WHERE h.to_status='WON' AND h.from_status IS DISTINCT FROM h.to_status)::int AS "uniqueWonProjects"
   FROM sales_stage_history h JOIN projects p ON p.id=h.project_id
   WHERE p.source='arch_hub_permit' AND h.changed_at>=NOW()-($1::int*INTERVAL '1 day')
   GROUP BY h.user_key
  )
  SELECT assigned.user_key AS "userKey",assigned."assignedLeads",assigned."activeLeads",assigned.overdue,
   COALESCE(activities."activityCount",0)::int AS "activityCount",
   COALESCE(activities."projectsTouched",0)::int AS "projectsTouched",
   COALESCE(outcomes."proposalEntries",0)::int AS "proposalEntries",
   COALESCE(outcomes."wonEntries",0)::int AS "wonEntries",
   COALESCE(outcomes."uniqueWonProjects",0)::int AS "uniqueWonProjects"
  FROM assigned LEFT JOIN activities ON activities.user_key=assigned.user_key
  LEFT JOIN outcomes ON outcomes.user_key=assigned.user_key
  ORDER BY COALESCE(outcomes."uniqueWonProjects",0) DESC,COALESCE(activities."activityCount",0) DESC,assigned.user_key ASC LIMIT 200`,[days]);
  res.json({days,members:result.rows,limit:200,timezone:'Asia/Seoul',
   note:'등록·진행·연락 지연은 현재 상태이며, 활동·제안·수주 진입은 선택 기간의 기록입니다. 수주 진입 현장 수는 기간 내 중복 제거 값이며 활동 대비 수주 전환율이 아닙니다. 단계 변경 이력 도입 이전 데이터는 제외됩니다.'});
 }catch(e){res.status(500).json({error:'담당자 종합 실적 조회 실패'});}
});

app.get('/api/admin/permits/team-outcomes-period',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const days=Number.parseInt(req.query.days,10)||30;
  if(![7,30,90].includes(days))return res.status(400).json({error:'기간은 7, 30, 90일 중 선택하세요.'});
  const rows=await query(`WITH events AS (
   SELECT h.user_key,h.project_id,h.to_status
   FROM sales_stage_history h JOIN projects p ON p.id=h.project_id
   WHERE p.source='arch_hub_permit' AND h.changed_at>=NOW()-($1::int*INTERVAL '1 day')
   AND h.to_status IN ('PROPOSAL','WON','LOST') AND h.from_status IS DISTINCT FROM h.to_status
  )
  SELECT user_key AS "userKey",
   COUNT(*) FILTER (WHERE to_status='PROPOSAL')::int AS "proposalEntries",
   COUNT(*) FILTER (WHERE to_status='WON')::int AS "wonEntries",
   COUNT(*) FILTER (WHERE to_status='LOST')::int AS "lostEntries",
   COUNT(DISTINCT project_id) FILTER (WHERE to_status='WON')::int AS "uniqueWonProjects"
  FROM events GROUP BY user_key ORDER BY "wonEntries" DESC,"proposalEntries" DESC,user_key ASC LIMIT 200`,[days]);
  res.json({days,members:rows.rows,limit:200,
   note:'단계 변경 이력 기능 도입 이후 기록된 이벤트만 포함합니다. 재진입한 현장은 WON 진입 횟수가 중복될 수 있으며, uniqueWonProjects는 중복 제거 수치입니다. 활동과 수주 사이의 인과관계나 전환율을 의미하지 않습니다.'});
 }catch(e){res.status(500).json({error:'담당자 기간별 단계 변경 현황 조회 실패'});}
});

app.get('/api/admin/permits/team-activity-period',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const days=Number.parseInt(req.query.days,10)||30;
  if(![7,30,90].includes(days))return res.status(400).json({error:'기간은 7, 30, 90일 중 선택하세요.'});
  const rows=await query(`SELECT a.user_key AS "userKey",
   COUNT(*)::int AS "activityCount",
   COUNT(DISTINCT a.project_id)::int AS "projectsTouched",
   COUNT(*) FILTER (WHERE a.activity_type='CALL')::int AS calls,
   COUNT(*) FILTER (WHERE a.activity_type='EMAIL')::int AS emails,
   COUNT(*) FILTER (WHERE a.activity_type='MEETING')::int AS meetings,
   COUNT(*) FILTER (WHERE a.activity_type='FOLLOW_UP')::int AS followUps
   FROM sales_activities a JOIN projects p ON p.id=a.project_id
   WHERE p.source='arch_hub_permit' AND a.created_at>=NOW()-($1::int*INTERVAL '1 day')
   GROUP BY a.user_key ORDER BY COUNT(*) DESC,a.user_key ASC LIMIT 200`,[days]);
  res.json({days,members:rows.rows,limit:200,
   note:'선택한 기간의 실제 영업 활동 기록만 집계합니다. 수주 실적은 현재 상태이므로 기간별 수주로 간주하지 않습니다. 활동 기록이 없는 담당자는 목록에서 제외됩니다.'});
 }catch(e){res.status(500).json({error:'담당자 기간별 영업 활동 조회 실패'});}
});

app.get('/api/admin/permits/team-performance',loadUser,requireAdminRole,async(req,res)=>{
 try{
  const rows=await query(`SELECT sp.user_key AS "userKey",
   COUNT(*)::int AS "assignedLeads",
   COUNT(*) FILTER (WHERE sp.status NOT IN ('WON','LOST'))::int AS "activeLeads",
   COUNT(*) FILTER (WHERE sp.status='WON')::int AS won,
   COUNT(*) FILTER (WHERE sp.status='LOST')::int AS lost,
   COUNT(*) FILTER (WHERE sp.priority='HIGH' AND sp.status NOT IN ('WON','LOST'))::int AS "highPriorityActive",
   COUNT(*) FILTER (WHERE sp.status NOT IN ('WON','LOST') AND sp.next_contact_date IS NULL)::int AS unscheduled,
   COUNT(*) FILTER (WHERE sp.status NOT IN ('WON','LOST') AND sp.next_contact_date<(NOW() AT TIME ZONE 'Asia/Seoul')::date)::int AS overdue,
   COUNT(*) FILTER (WHERE sp.status NOT IN ('WON','LOST') AND sp.next_contact_date=(NOW() AT TIME ZONE 'Asia/Seoul')::date)::int AS today
   FROM sales_pipeline sp JOIN projects p ON p.id=sp.project_id
   WHERE p.source='arch_hub_permit'
   GROUP BY sp.user_key ORDER BY COUNT(*) DESC,sp.user_key ASC LIMIT 200`);
  const activity=await query(`SELECT a.user_key AS "userKey",
   COUNT(*) FILTER (WHERE a.created_at>=NOW()-INTERVAL '30 days')::int AS "last30Days"
   FROM sales_activities a JOIN projects p ON p.id=a.project_id
   WHERE p.source='arch_hub_permit' AND a.created_at>=NOW()-INTERVAL '30 days'
   GROUP BY a.user_key`);
  const activityMap=new Map(activity.rows.map(r=>[r.userKey,r.last30Days]));
  res.json({members:rows.rows.map(r=>({...r,activities30Days:activityMap.get(r.userKey)||0})),
   limit:200,timezone:'Asia/Seoul',
   note:'관리자 전용 현황입니다. userKey는 영업 관리 데이터의 사용자 식별자이며, 동일 현장이 여러 사용자에게 등록되면 각각 집계됩니다. 최대 200명 표시.'});
 }catch(e){res.status(500).json({error:'담당자별 영업 현황 조회 실패'});}
});

app.get('/api/permits/my-workload',loadUser,async(req,res)=>{
 try{
  const userKey=String(req.user.id);
  const base="FROM sales_pipeline sp JOIN projects p ON p.id=sp.project_id WHERE sp.user_key=$1 AND p.source='arch_hub_permit'";
  const totals=await query(`SELECT COUNT(*)::int AS "assignedLeads",
   COUNT(*) FILTER (WHERE sp.status NOT IN ('WON','LOST'))::int AS "activeLeads",
   COUNT(*) FILTER (WHERE sp.status='WON')::int AS won,
   COUNT(*) FILTER (WHERE sp.status='LOST')::int AS lost,
   COUNT(*) FILTER (WHERE sp.priority='HIGH' AND sp.status NOT IN ('WON','LOST'))::int AS "highPriorityActive",
   COUNT(*) FILTER (WHERE sp.status NOT IN ('WON','LOST') AND sp.next_contact_date IS NULL)::int AS unscheduled,
   COUNT(*) FILTER (WHERE sp.status NOT IN ('WON','LOST') AND sp.next_contact_date<(NOW() AT TIME ZONE 'Asia/Seoul')::date)::int AS overdue,
   COUNT(*) FILTER (WHERE sp.status NOT IN ('WON','LOST') AND sp.next_contact_date=(NOW() AT TIME ZONE 'Asia/Seoul')::date)::int AS today
   ${base}`,[userKey]);
  const activity=await query(`SELECT COUNT(*) FILTER (WHERE a.created_at>=NOW()-INTERVAL '7 days')::int AS "last7Days",
   COUNT(*) FILTER (WHERE a.created_at>=NOW()-INTERVAL '30 days')::int AS "last30Days",
   COUNT(DISTINCT a.project_id) FILTER (WHERE a.created_at>=NOW()-INTERVAL '30 days')::int AS "touchedProjects30Days"
   FROM sales_activities a JOIN projects p ON p.id=a.project_id
   WHERE a.user_key=$1 AND p.source='arch_hub_permit'`,[userKey]);
  res.json({summary:totals.rows[0],activity:activity.rows[0],timezone:'Asia/Seoul',
   note:'로그인한 사용자 본인의 영업 대상 및 활동만 집계합니다. 배정 현장 수는 영업 관리에 등록한 현장 수이며, 조직 전체 담당자 비교가 아닙니다.'});
 }catch(e){res.status(500).json({error:'담당자 영업 업무 현황 조회 실패'});}
});

app.get('/api/permits/followup-command-center',loadUser,async(req,res)=>{
 try{
  const userKey=String(req.user.id);
  const base="FROM sales_pipeline sp JOIN projects p ON p.id=sp.project_id WHERE sp.user_key=$1 AND p.source='arch_hub_permit' AND sp.status NOT IN ('WON','LOST')";
  const counts=await query(`SELECT COUNT(*)::int AS "openLeads",
   COUNT(*) FILTER (WHERE sp.next_contact_date IS NULL)::int AS unscheduled,
   COUNT(*) FILTER (WHERE sp.next_contact_date<(NOW() AT TIME ZONE 'Asia/Seoul')::date)::int AS overdue,
   COUNT(*) FILTER (WHERE sp.next_contact_date=(NOW() AT TIME ZONE 'Asia/Seoul')::date)::int AS today,
   COUNT(*) FILTER (WHERE sp.next_contact_date>(NOW() AT TIME ZONE 'Asia/Seoul')::date)::int AS upcoming
   ${base}`,[userKey]);
  const rows=await query(`SELECT p.id,p.name,p.region,sp.status,sp.priority,
   sp.next_contact_date AS "nextContactDate",sp.updated_at AS "updatedAt",
   CASE WHEN sp.next_contact_date IS NULL THEN 'UNSCHEDULED'
    WHEN sp.next_contact_date<(NOW() AT TIME ZONE 'Asia/Seoul')::date THEN 'OVERDUE'
    WHEN sp.next_contact_date=(NOW() AT TIME ZONE 'Asia/Seoul')::date THEN 'TODAY'
    ELSE 'UPCOMING' END AS category,
   CASE WHEN sp.next_contact_date IS NOT NULL AND sp.next_contact_date<(NOW() AT TIME ZONE 'Asia/Seoul')::date
    THEN ((NOW() AT TIME ZONE 'Asia/Seoul')::date-sp.next_contact_date)::int ELSE 0 END AS "overdueDays"
   ${base} AND (sp.next_contact_date IS NULL OR sp.next_contact_date<=(NOW() AT TIME ZONE 'Asia/Seoul')::date)
   ORDER BY CASE WHEN sp.next_contact_date<(NOW() AT TIME ZONE 'Asia/Seoul')::date THEN 0
    WHEN sp.next_contact_date=(NOW() AT TIME ZONE 'Asia/Seoul')::date THEN 1 ELSE 2 END,
    CASE sp.priority WHEN 'HIGH' THEN 0 WHEN 'NORMAL' THEN 1 ELSE 2 END,
    sp.next_contact_date ASC NULLS LAST,sp.updated_at ASC,p.id DESC LIMIT 100`,[userKey]);
  res.json({summary:counts.rows[0],actionRequired:rows.rows,limit:100,timezone:'Asia/Seoul',
   note:'기한 초과, 오늘 연락, 일정 미등록 현장을 포함합니다. 최대 100건을 표시하며 향후 예정은 집계에만 포함됩니다.'});
 }catch(e){res.status(500).json({error:'영업 연락 종합 현황 조회 실패'});}
});

app.get('/api/permits/unscheduled-followups',loadUser,async(req,res)=>{
 try{
  const limit=Math.min(100,Math.max(1,Number.parseInt(req.query.limit,10)||50));
  const offset=Math.max(0,Math.min(100000,Number.parseInt(req.query.offset,10)||0));
  const userKey=String(req.user.id);
  const base="FROM sales_pipeline sp JOIN projects p ON p.id=sp.project_id WHERE sp.user_key=$1 AND p.source='arch_hub_permit' AND sp.status NOT IN ('WON','LOST') AND sp.next_contact_date IS NULL";
  const total=await query(`SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE sp.priority='HIGH')::int AS "highPriority" ${base}`,[userKey]);
  const rows=await query(`SELECT p.id,p.name,p.region,sp.status,sp.priority,sp.updated_at AS "updatedAt"
   ${base} ORDER BY CASE sp.priority WHEN 'HIGH' THEN 0 WHEN 'NORMAL' THEN 1 ELSE 2 END ASC,sp.updated_at ASC,p.id DESC LIMIT $2 OFFSET $3`,
   [userKey,limit,offset]);
  res.json({summary:total.rows[0],rows:rows.rows,limit,offset,
   note:'수주·실패를 제외한 영업 관리 현장 중 다음 연락 예정일이 없는 현장입니다. 오래된 갱신일과 높은 중요도를 우선 표시합니다.'});
 }catch(e){res.status(500).json({error:'연락 일정 미등록 현장 조회 실패'});}
});

app.get('/api/permits/sales-stagnation',loadUser,async(req,res)=>{
 try{
  const days=Number.parseInt(req.query.days,10)||14;
  if(![7,14,30,60,90].includes(days))return res.status(400).json({error:'정체 기준은 7, 14, 30, 60, 90일 중 선택하세요.'});
  const limit=Math.min(100,Math.max(1,Number.parseInt(req.query.limit,10)||50));
  const userKey=String(req.user.id);
  const base=`FROM sales_pipeline sp JOIN projects p ON p.id=sp.project_id
   LEFT JOIN LATERAL (
    SELECT h.changed_at FROM sales_stage_history h
    WHERE h.project_id=sp.project_id AND h.user_key=sp.user_key AND h.to_status=sp.status
    ORDER BY h.changed_at DESC,h.id DESC LIMIT 1
   ) last_stage ON TRUE
   WHERE sp.user_key=$1 AND p.source='arch_hub_permit'
   AND sp.status NOT IN ('WON','LOST') AND last_stage.changed_at IS NOT NULL`;
  const summary=await query(`SELECT COUNT(*)::int AS "trackedOpen",
   COUNT(*) FILTER (WHERE last_stage.changed_at <= NOW()-($2::int*INTERVAL '1 day'))::int AS stagnant
   ${base}`,[userKey,days]);
  const rows=await query(`SELECT p.id,p.name,p.region,sp.status,sp.priority,
   last_stage.changed_at AS "stageEnteredAt",
   FLOOR(EXTRACT(EPOCH FROM (NOW()-last_stage.changed_at))/86400)::int AS "daysInStage"
   ${base} AND last_stage.changed_at <= NOW()-($2::int*INTERVAL '1 day')
   ORDER BY last_stage.changed_at ASC,CASE sp.priority WHEN 'HIGH' THEN 0 WHEN 'NORMAL' THEN 1 ELSE 2 END ASC,p.id DESC LIMIT $3`,
   [userKey,days,limit]);
  res.json({days,summary:summary.rows[0],rows:rows.rows,limit,
   note:'단계 체류 기간은 변경 이력에 기록된 가장 최근 현재 단계 진입 시각 기준입니다. 변경 이력 기능 도입 이전부터 유지된 단계는 계산에서 제외됩니다. 영업 활동이 없어도 단계 변경이 없다면 정체로 분류됩니다.'});
 }catch(e){res.status(500).json({error:'영업 정체 현장 분석 실패'});}
});

app.get('/api/permits/sales-conversions',loadUser,async(req,res)=>{
 try{
  const days=Number.parseInt(req.query.days,10)||30;
  if(![7,30,90,365].includes(days))return res.status(400).json({error:'기간은 7, 30, 90, 365일 중 선택하세요.'});
  const userKey=String(req.user.id);
  const events=await query(`SELECT h.project_id AS "projectId",h.from_status AS "fromStatus",
   h.to_status AS "toStatus",h.changed_at AS "changedAt"
   FROM sales_stage_history h JOIN projects p ON p.id=h.project_id
   WHERE h.user_key=$1 AND p.source='arch_hub_permit'
   AND h.changed_at >= NOW()-($2::int * INTERVAL '1 day')
   ORDER BY h.changed_at ASC,h.id ASC LIMIT 20000`,[userKey,days]);
  const stages=['NEW','CONTACTED','QUALIFIED','PROPOSAL','WON','LOST'];
  const counts=Object.fromEntries(stages.map(k=>[k,0]));
  const unique=Object.fromEntries(stages.map(k=>[k,new Set()]));
  const transitions={};
  for(const e of events.rows){
   if(!Object.prototype.hasOwnProperty.call(counts,e.toStatus))continue;
   counts[e.toStatus]++;
   unique[e.toStatus].add(String(e.projectId));
   const from=e.fromStatus||'INITIAL',key=from+' → '+e.toStatus;
   transitions[key]=(transitions[key]||0)+1;
  }
  const pairs=Object.entries(transitions).map(([transition,count])=>({transition,count})).sort((a,b)=>b.count-a.count);
  res.json({days,eventCount:events.rows.length,truncated:events.rows.length===20000,
   entries:counts,uniqueProjects:Object.fromEntries(stages.map(k=>[k,unique[k].size])),
   transitions:pairs,
   note:'선택 기간 내 기록된 단계 진입 횟수와 고유 현장 수입니다. 단계 건너뛰기·재진입이 가능하므로 단계 간 전환율로 해석하면 안 됩니다. 최대 20,000개 이벤트를 분석합니다.'});
 }catch(e){res.status(500).json({error:'영업 단계 전환 현황 분석 실패'});}
});

app.get('/api/permits/sales-stage-history',loadUser,async(req,res)=>{
 try{
  const limit=Math.min(100,Math.max(1,Number.parseInt(req.query.limit,10)||50));
  const offset=Math.max(0,Math.min(100000,Number.parseInt(req.query.offset,10)||0));
  const rows=await query(`SELECT h.id,h.project_id AS "projectId",p.name AS "projectName",
   h.from_status AS "fromStatus",h.to_status AS "toStatus",h.changed_at AS "changedAt"
   FROM sales_stage_history h JOIN projects p ON p.id=h.project_id
   WHERE h.user_key=$1 AND p.source='arch_hub_permit'
   ORDER BY h.changed_at DESC,h.id DESC LIMIT $2 OFFSET $3`,
   [String(req.user.id),limit,offset]);
  const summary=await query(`SELECT COUNT(*)::int AS transitions,
   COUNT(*) FILTER (WHERE h.to_status='WON' AND h.from_status IS DISTINCT FROM 'WON')::int AS "wonEntries",
   COUNT(*) FILTER (WHERE h.to_status='PROPOSAL' AND h.from_status IS DISTINCT FROM 'PROPOSAL')::int AS "proposalEntries"
   FROM sales_stage_history h JOIN projects p ON p.id=h.project_id
   WHERE h.user_key=$1 AND p.source='arch_hub_permit'`,[String(req.user.id)]);
  res.json({rows:rows.rows,summary:summary.rows[0],limit,offset,
   note:'변경 이력 기능 배포 이후의 단계 변경만 기록합니다. 기존 영업 단계는 소급 복원되지 않습니다. 동일 현장의 재진입은 여러 번 집계됩니다.'});
 }catch(e){res.status(500).json({error:'영업 단계 변경 이력 조회 실패'});}
});

app.get('/api/permits/sales-performance',loadUser,async(req,res)=>{
 try{
  const userKey=String(req.user.id);
  const stats=await query(`SELECT COUNT(*)::int AS total,
   COUNT(*) FILTER (WHERE sp.status='NEW')::int AS "newLeads",
   COUNT(*) FILTER (WHERE sp.status='CONTACTED')::int AS contacted,
   COUNT(*) FILTER (WHERE sp.status='QUALIFIED')::int AS qualified,
   COUNT(*) FILTER (WHERE sp.status='PROPOSAL')::int AS proposals,
   COUNT(*) FILTER (WHERE sp.status='WON')::int AS won,
   COUNT(*) FILTER (WHERE sp.status='LOST')::int AS lost,
   COUNT(*) FILTER (WHERE sp.status IN ('CONTACTED','QUALIFIED','PROPOSAL','WON','LOST'))::int AS "progressedBeyondNew",
   COUNT(*) FILTER (WHERE sp.status IN ('WON','LOST'))::int AS "closedDeals"
   FROM sales_pipeline sp JOIN projects p ON p.id=sp.project_id
   WHERE sp.user_key=$1 AND p.source='arch_hub_permit'`,[userKey]);
  const q=stats.rows[0],percent=(num,den)=>den?Math.round(num*1000/den)/10:null;
  const activities=await query(`SELECT COUNT(*)::int AS total,
   COUNT(*) FILTER (WHERE a.created_at>=NOW()-INTERVAL '30 days')::int AS "last30Days",
   COUNT(DISTINCT a.project_id)::int AS "projectsTouched"
   FROM sales_activities a JOIN projects p ON p.id=a.project_id
   WHERE a.user_key=$1 AND p.source='arch_hub_permit'`,[userKey]);
  res.json({counts:q,activity:activities.rows[0],rates:{
   progressedRate:percent(q.progressedBeyondNew,q.total),
   winRateAll:percent(q.won,q.total),
   winRateClosed:percent(q.won,q.closedDeals)
  },note:'현재 영업 단계의 스냅샷으로 계산한 비율입니다. 단계별 이동 이력이 없으므로 실제 퍼널 전환율이나 기간별 수주율은 아닙니다. 종료 건이 없으면 종료건 수주율은 null입니다.'});
 }catch(e){res.status(500).json({error:'영업 성과 분석 실패'});}
});

app.get('/api/permits/sales-overview',loadUser,async(req,res)=>{
 try{
  const userKey=String(req.user.id);
  const base="FROM sales_pipeline sp JOIN projects p ON p.id=sp.project_id WHERE sp.user_key=$1 AND p.source='arch_hub_permit'";
  const summary=await query(`SELECT COUNT(*)::int AS total,
   COUNT(*) FILTER (WHERE sp.priority='HIGH')::int AS "highPriority",
   COUNT(*) FILTER (WHERE sp.status='NEW')::int AS "newLeads",
   COUNT(*) FILTER (WHERE sp.status='CONTACTED')::int AS contacted,
   COUNT(*) FILTER (WHERE sp.status='QUALIFIED')::int AS qualified,
   COUNT(*) FILTER (WHERE sp.status='PROPOSAL')::int AS proposals,
   COUNT(*) FILTER (WHERE sp.status='WON')::int AS won,
   COUNT(*) FILTER (WHERE sp.status='LOST')::int AS lost,
   COUNT(*) FILTER (WHERE sp.status NOT IN ('WON','LOST') AND sp.next_contact_date<(NOW() AT TIME ZONE 'Asia/Seoul')::date)::int AS overdue,
   COUNT(*) FILTER (WHERE sp.status NOT IN ('WON','LOST') AND sp.next_contact_date=(NOW() AT TIME ZONE 'Asia/Seoul')::date)::int AS today
   ${base}`,[userKey]);
  const urgent=await query(`SELECT p.id,p.name,p.region,sp.status,sp.priority,sp.next_contact_date AS "nextContactDate",
   GREATEST(0,((NOW() AT TIME ZONE 'Asia/Seoul')::date-sp.next_contact_date))::int AS "overdueDays"
   ${base} AND sp.status NOT IN ('WON','LOST') AND sp.next_contact_date<=(NOW() AT TIME ZONE 'Asia/Seoul')::date
   ORDER BY sp.next_contact_date ASC,CASE sp.priority WHEN 'HIGH' THEN 0 WHEN 'NORMAL' THEN 1 ELSE 2 END ASC,p.id DESC LIMIT 20`,[userKey]);
  const important=await query(`SELECT p.id,p.name,p.region,sp.status,sp.priority,sp.next_contact_date AS "nextContactDate"
   ${base} AND sp.priority='HIGH' AND sp.status NOT IN ('WON','LOST')
   ORDER BY sp.updated_at DESC LIMIT 20`,[userKey]);
  res.json({summary:summary.rows[0],urgent:urgent.rows,highPriority:important.rows,timezone:'Asia/Seoul'});
 }catch(e){res.status(500).json({error:'영업 통합 현황 조회 실패'});}
});

app.get('/api/permits/followups',loadUser,async(req,res)=>{
 try{
  const limit=Math.min(100,Math.max(1,Number.parseInt(req.query.limit,10)||50));
  const offset=Math.max(0,Math.min(100000,Number.parseInt(req.query.offset,10)||0));
  const status=String(req.query.when||'all');
  if(!['all','overdue','today','upcoming'].includes(status))return res.status(400).json({error:'잘못된 일정 필터'});
  const filters={all:'',overdue:" AND sp.next_contact_date<(NOW() AT TIME ZONE 'Asia/Seoul')::date",today:" AND sp.next_contact_date=(NOW() AT TIME ZONE 'Asia/Seoul')::date",upcoming:" AND sp.next_contact_date>(NOW() AT TIME ZONE 'Asia/Seoul')::date"};
  const base="FROM sales_pipeline sp JOIN projects p ON p.id=sp.project_id WHERE sp.user_key=$1 AND p.source='arch_hub_permit' AND sp.next_contact_date IS NOT NULL AND sp.status NOT IN ('WON','LOST')";
  const totals=await query(`SELECT COUNT(*)::int AS total,
   COUNT(*) FILTER (WHERE sp.next_contact_date<(NOW() AT TIME ZONE 'Asia/Seoul')::date)::int AS overdue,
   COUNT(*) FILTER (WHERE sp.next_contact_date=(NOW() AT TIME ZONE 'Asia/Seoul')::date)::int AS today,
   COUNT(*) FILTER (WHERE sp.next_contact_date>(NOW() AT TIME ZONE 'Asia/Seoul')::date)::int AS upcoming ${base}`,[String(req.user.id)]);
  const rows=await query(`SELECT p.id,p.name,p.address,p.region,sp.status,sp.note,sp.priority,
   sp.next_contact_date AS "nextContactDate",sp.updated_at AS "updatedAt",
   GREATEST(0,((NOW() AT TIME ZONE 'Asia/Seoul')::date-sp.next_contact_date))::int AS "overdueDays",
   CASE WHEN sp.next_contact_date<(NOW() AT TIME ZONE 'Asia/Seoul')::date THEN 'OVERDUE'
    WHEN sp.next_contact_date=(NOW() AT TIME ZONE 'Asia/Seoul')::date THEN 'TODAY'
    ELSE 'UPCOMING' END AS "urgency"
   ${base}${filters[status]} ORDER BY CASE WHEN sp.next_contact_date<=(NOW() AT TIME ZONE 'Asia/Seoul')::date THEN 0 ELSE 1 END ASC,CASE sp.priority WHEN 'HIGH' THEN 0 WHEN 'NORMAL' THEN 1 ELSE 2 END ASC,sp.next_contact_date ASC,p.id DESC LIMIT $2 OFFSET $3`,
   [String(req.user.id),limit,offset]);
  res.json({summary:totals.rows[0],rows:rows.rows,when:status,limit,offset,
   note:'날짜는 한국 표준시(Asia/Seoul)를 기준으로 계산합니다.'});
 }catch(e){res.status(500).json({error:'영업 연락 일정 조회 실패'});}
});

app.get('/api/permits/pipeline',loadUser,async(req,res)=>{
 try{
  const allowed=['ALL','NEW','CONTACTED','QUALIFIED','PROPOSAL','WON','LOST'];
  const status=String(req.query.status||'ALL').toUpperCase();
  if(!allowed.includes(status))return res.status(400).json({error:'잘못된 영업 단계'});
  const limit=Math.min(100,Math.max(1,Number.parseInt(req.query.limit,10)||50));
  const offset=Math.max(0,Math.min(100000,Number.parseInt(req.query.offset,10)||0));
  const args=[String(req.user.id)];
  let filter='';
  if(status!=='ALL'){args.push(status);filter=' AND sp.status=$2';}
  const count=await query(`SELECT COUNT(*)::int AS total FROM sales_pipeline sp JOIN projects p ON p.id=sp.project_id WHERE sp.user_key=$1 AND p.source='arch_hub_permit'${filter}`,args);
  const rows=await query(`SELECT p.id,p.name,p.address,p.region,p.building_type AS "buildingType",p.stage,p.permit_date AS "permitDate",p.area_sqm AS "areaSqm",p.owner,
   sp.status,sp.note,sp.priority,sp.next_contact_date AS "nextContactDate",sp.updated_at AS "updatedAt"
   FROM sales_pipeline sp JOIN projects p ON p.id=sp.project_id
   WHERE sp.user_key=$1 AND p.source='arch_hub_permit'${filter}
   ORDER BY sp.updated_at DESC,p.id DESC LIMIT $${args.length+1} OFFSET $${args.length+2}`,[...args,limit,offset]);
  res.json({rows:rows.rows,total:count.rows[0].total,limit,offset});
 }catch(e){res.status(500).json({error:'건축허가 영업 목록 조회 실패'});}
});


app.post('/api/permits/leads/pipeline/bulk',loadUser,async(req,res)=>{
 const ids=req.body?.projectIds;
 if(!Array.isArray(ids)||!ids.length||ids.length>30||!ids.every(x=>Number.isSafeInteger(x)&&x>0))
  return res.status(400).json({error:'현장 ID는 1~30개의 양의 정수여야 합니다.'});
 if(new Set(ids).size!==ids.length)return res.status(400).json({error:'중복 현장 ID가 있습니다.'});
 try{
  const result=await query(`WITH valid AS (
   SELECT id FROM projects WHERE id=ANY($1::int[]) AND source='arch_hub_permit'
  ), inserted AS (
   INSERT INTO sales_pipeline(project_id,user_key,status,note)
   SELECT id,$2,'NEW','' FROM valid
   ON CONFLICT(project_id,user_key) DO NOTHING RETURNING project_id
  )
  SELECT (SELECT COUNT(*)::int FROM inserted) AS inserted,
   (SELECT COUNT(*)::int FROM valid) AS valid`,[ids,String(req.user.id)]);
  const row=result.rows[0];
  res.json({requested:ids.length,added:row.inserted,alreadyRegistered:row.valid-row.inserted,notFound:ids.length-row.valid,
   note:'기존 등록 현장의 영업 상태·메모는 변경하지 않았습니다.'});
 }catch(e){res.status(500).json({error:'영업 후보 일괄 등록 실패'});}
});

app.post('/api/permits/leads/:id/pipeline',loadUser,async(req,res)=>{
 if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'잘못된 현장 ID'});
 const status=String(req.body?.status||'NEW');
 if(!['NEW','CONTACTED','QUALIFIED','PROPOSAL','WON','LOST'].includes(status))
  return res.status(400).json({error:'지원하지 않는 영업 상태입니다.'});
 const note=String(req.body?.note||'').slice(0,1000);
 try{
  const p=await query("SELECT id FROM projects WHERE id=$1 AND source='arch_hub_permit'",[req.params.id]);
  if(!p.rows.length)return res.status(404).json({error:'건축허가 현장을 찾을 수 없습니다.'});
  await query(`INSERT INTO sales_pipeline(project_id,user_key,status,note) VALUES($1,$2,$3,$4)
   ON CONFLICT(project_id,user_key) DO UPDATE SET status=EXCLUDED.status,note=EXCLUDED.note,updated_at=NOW()`,
   [req.params.id,String(req.user.id),status,note]);
  res.json({ok:true,projectId:Number(req.params.id),status});
 }catch(e){res.status(500).json({error:'영업 대상 등록 실패'});}
});

// Early-stage ArchHUB permit lead ranking: transparent heuristic, not a sales forecast.
app.get('/api/permits/leads',async(req,res)=>{
 try{
  const profile=profiles[req.query.profile]?req.query.profile:'automation';
  const limit=Math.min(100,Math.max(1,Number.parseInt(req.query.limit,10)||30));
  const rows=await query(`SELECT p.*,
   (SELECT COUNT(*)::int FROM project_contacts c WHERE c.project_id=p.id) AS contact_count,
   (SELECT sp.status FROM sales_pipeline sp WHERE sp.project_id=p.id AND sp.user_key=$1) AS pipeline_status
   FROM projects p WHERE p.source='arch_hub_permit' ORDER BY p.updated_at DESC LIMIT 2000`,[String(req.user.id)]);
  const now=Date.now();
  const ranked=rows.rows.map(p=>{
   const base=scoreProject(p,profile);
   const days=p.permit_date?Math.floor((now-new Date(p.permit_date).getTime())/86400000):null;
   const freshness=days!==null&&days>=0&&days<=90?15:days!==null&&days<=365&&days>=0?8:0;
   const early=p.stage==='PERMIT'?10:0;
   const dataQuality=(p.address?3:0)+(p.permit_date?2:0)+(p.owner?3:0)+(Number(p.contact_count)>0?2:0);
   const score=Math.min(100,Math.round(base*0.65+freshness+early+dataQuality));
   const reasons=[];
   if(early)reasons.push('허가 단계');
   if(freshness)reasons.push('최근 허가일');
   if(base>=50)reasons.push('업종·규모 적합');
   if(Number(p.contact_count)>0)reasons.push('연락처 등록');
   return {id:p.id,name:p.name,address:p.address,region:p.region,buildingType:p.building_type,
    stage:p.stage,permitDate:p.permit_date,areaSqm:p.area_sqm,owner:p.owner,
    contactCount:p.contact_count,pipelineStatus:p.pipeline_status,score,reasons};
  }).sort((a,b)=>b.score-a.score||(new Date(b.permitDate||0)-new Date(a.permitDate||0))).slice(0,limit);
  res.json({profile:profiles[profile].label,rows:ranked,scanned:rows.rows.length,
   note:'최근 갱신 2,000건 내 휴리스틱 순위입니다. 실제 수주 가능성이나 전국 전체 현장 순위를 보장하지 않습니다.'});
 }catch(e){res.status(500).json({error:'건축허가 영업 우선순위 조회 실패'});}
});

registerRecommendationRoutes(app,{query,regionAliases});

app.get("/api/favorites", async (req, res) => {
  try {
    const r = await query(`SELECT p.* FROM projects p JOIN favorites f ON f.project_id=p.id WHERE f.user_key=$1 ORDER BY f.created_at DESC`, [String(req.user.id)]);
    res.json({ rows: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/export.csv", async (req, res) => {
  try {
    const r = await query(`SELECT name AS "현장명",address AS "주소",region AS "시도",district AS "시군구",building_type AS "건물용도",stage AS "진행단계",permit_date AS "허가일",start_date AS "착공일",completion_date AS "사용승인일",owner AS "건축주/발주처",designer AS "설계사",supervisor AS "감리사",contractor AS "시공사",area_sqm AS "연면적" FROM projects ORDER BY updated_at DESC LIMIT 20000`);
    const headers = Object.keys(r.rows[0] || { "현장명": "" });
    const csv = [headers.join(","), ...r.rows.map(row => headers.map(h => `"${String(row[h] ?? "").replace(/"/g, '""')}"`).join(","))].join("\r\n");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=build-signal-projects.csv");
    res.send("\uFEFF" + csv);
  } catch (e) { res.status(500).send(e.message); }
});

app.post("/api/ingest/projects", requireAdminRole, requireAdmin, async (req, res) => {
  const source = String(req.body.source || "external").slice(0, 200);
  const projects = Array.isArray(req.body.projects) ? req.body.projects.slice(0, 5000) : [];
  let inserted = 0;
  try {
    for (const p of projects) {
      if (!p.name) continue;
      const values = [
        source, p.externalId || null, p.name, p.address || null, p.region || null, p.district || null,
        p.buildingType || null, STAGES.includes(p.stage) ? p.stage : "UNKNOWN",
        normalizeDate(p.permitDate), normalizeDate(p.startDate), normalizeDate(p.completionDate),
        p.floorsAbove || null, p.floorsBelow || null, p.areaSqm || null, p.estimatedCost || null,
        p.owner || null, p.designer || null, p.supervisor || null, p.contractor || null,
        p.sourceUrl || null, normalizeDate(p.sourceUpdatedAt)
      ];
      const result = await query(`INSERT INTO projects(source,external_id,name,address,region,district,building_type,stage,permit_date,start_date,completion_date,floors_above,floors_below,area_sqm,estimated_cost,owner,designer,supervisor,contractor,source_url,source_updated_at)
        VALUES(${values.map((_,i)=>`$${i+1}`).join(",")})
        ON CONFLICT(source,external_id) DO UPDATE SET name=EXCLUDED.name,address=EXCLUDED.address,region=EXCLUDED.region,district=EXCLUDED.district,building_type=EXCLUDED.building_type,stage=EXCLUDED.stage,permit_date=EXCLUDED.permit_date,start_date=EXCLUDED.start_date,completion_date=EXCLUDED.completion_date,owner=EXCLUDED.owner,designer=EXCLUDED.designer,supervisor=EXCLUDED.supervisor,source_url=EXCLUDED.source_url,source_updated_at=EXCLUDED.source_updated_at,updated_at=NOW()
        RETURNING (xmax = 0) AS inserted`, values);
      if (result.rows[0]?.inserted) inserted++;
    }
    await query("INSERT INTO ingest_logs(source,received_count,inserted_count,status,message) VALUES($1,$2,$3,'SUCCESS','Ingest completed')", [source, projects.length, inserted]);
    res.json({ ok: true, received: projects.length, insertedOrUpdated: projects.length, inserted });
  } catch (e) {
    await query("INSERT INTO ingest_logs(source,received_count,inserted_count,status,message) VALUES($1,$2,$3,'ERROR',$4)", [source, projects.length, inserted, e.message]).catch(()=>{});
    res.status(500).json({ error: e.message, insertedBeforeError: inserted });
  }
});

app.get("/api/admin/ingest-logs", requireAdmin, async (req,res) => {
  const r = await query("SELECT * FROM ingest_logs ORDER BY created_at DESC LIMIT 100");
  res.json({ rows: r.rows });
});

app.post("/api/admin/demo-seed", requireAdmin, async (req,res) => {
  const demo = [
    ["DEMO-001","강남 업무시설 신축 프로젝트","서울특별시 강남구 테헤란로","서울특별시","강남구","업무시설","PERMIT","2026-10-12",null,null,22,5,28000,"가상 건축주 A","가상 설계사 B","가상 감리사 C",null],
    ["DEMO-002","부산 해운대 호텔 신축 프로젝트","부산광역시 해운대구 해운대로","부산광역시","해운대구","숙박시설","STARTED","2026-06-03","2026-09-18",null,18,3,19000,"가상 시행사 D","가상 설계사 E","가상 감리사 F","가상 시공사 G"],
    ["DEMO-003","인천 물류센터 증축 프로젝트","인천광역시 서구 산업로","인천광역시","서구","창고시설","BID","2026-10-29",null,null,4,1,14000,"가상 발주처 H",null,null,null],
    ["DEMO-004","제주 리조트 신축 프로젝트","제주특별자치도 서귀포시 중문관광로","제주특별자치도","서귀포시","숙박시설","PERMIT","2026-10-20",null,null,12,2,16000,"가상 건축주 I","가상 설계사 J","가상 감리사 K",null],
    ["DEMO-005","대전 연구시설 신축 프로젝트","대전광역시 유성구 대학로","대전광역시","유성구","교육연구시설","COMPLETED","2026-03-10","2026-05-01","2026-10-25",10,2,11000,"가상 기관 L","가상 설계사 M","가상 감리사 N","가상 시공사 O"]
  ];
  let n=0;
  for (const d of demo) {
    await query(`INSERT INTO projects(source,external_id,name,address,region,district,building_type,stage,permit_date,start_date,completion_date,floors_above,floors_below,area_sqm,owner,designer,supervisor,contractor)
      VALUES('demo',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
      ON CONFLICT(source,external_id) DO NOTHING`, d);
    n++;
  }
  res.json({ ok:true, attempted:n, notice:"데모 데이터는 실제 현장정보가 아닙니다." });
});

app.get("/login", (req,res)=>res.sendFile(path.join(__dirname,"..","public","login.html")));
const hubCollector=createHubCollector({query,transaction});
app.get("/api/ingestion/hub-construction",async(req,res)=>{try{res.json(await hubConstructionStatus(query));}catch{res.status(500).json({error:"HUB 관계자 연계 현황 조회 실패"});}});
const awardCollector=createAwardCollector({query,transaction});
const awardServicesCollector=createAwardCollector({query,transaction,operation:'services'});
registerAwardRoutes(app,{query,regionAliases,loadUser});
const earlyCollector=createEarlyCollector({query,transaction});
const directorySync=createDirectorySync({query,transaction});
const environmentCollector=createEnvironmentCollector({query,transaction});
const seoulCollector=createSeoulCollector({query,transaction});
const reviewExtractor=createReviewExtractor({query,transaction});
const nationalReviewCollector=createNationalReviewCollector({query,transaction});
const automaticIngest=createAutoIngest({query,
 busy:source=>source==='bids'?g2bJob?.status==='running':permitJob?.status==='running',
 permit:async opts=>{
  const job={status:'running',automatic:true,received:0,inserted:0,updated:0,skipped:0,pages:0,startedAt:new Date().toISOString()};
  await permitSync(job,opts);return job;
 },
 bids:async opts=>{
  const job={...opts,status:'running',startedAt:new Date().toISOString(),completedWindows:0,totalWindows:0,received:0,inserted:0,updated:0,skipped:0,pages:0,current:'',errors:[]};
  g2bJob=job;await g2bRunJob(job);
  if(job.status!=='completed')throw Error(job.errors[0]||'나라장터 자동 수집 실패');
 }
});
app.get('/api/regions',(req,res)=>res.json({regions:provinces,catalogDate:regionCatalogMeta.retrievedOn}));
let nationalCoverageCache=null,nationalCoverageLoading=null;
app.get('/api/ingestion/coverage',async(req,res)=>{
 try{
  if(!nationalCoverageCache||nationalCoverageCache.expiresAt<Date.now()){
   if(!nationalCoverageLoading)nationalCoverageLoading=(async()=>{
    const [stats,directories,environment,reviewStates,reviewDocuments]=await Promise.all([
     query(REGION_STATS_SQL),query('SELECT source,last_success_at,last_error,record_count FROM directory_sync_state'),
     query("SELECT s.last_success_at,s.last_error,COUNT(p.id)::int AS total,COUNT(p.id) FILTER (WHERE p.region IS NULL)::int AS unlocated FROM auto_ingest_state s LEFT JOIN projects p ON p.source=s.source WHERE s.source='environment_review' GROUP BY s.source,s.last_success_at,s.last_error"),
     query('SELECT id,last_attempt_at,last_success_at,last_error,index_count,archive_page,last_cycle_at FROM national_review_streams'),
     query("SELECT nr.region AS publisher_region,COUNT(*)::int documents,COUNT(*) FILTER(WHERE n.status='checked')::int checked,COUNT(*) FILTER(WHERE n.status='error')::int failed FROM national_review_notices n LEFT JOIN national_review_notice_regions nr ON nr.doc_id=n.doc_id GROUP BY nr.region")
    ]);
    const data=nationalCoverage({stats:stats.rows,directories:directories.rows,environment:environment.rows[0],reviewStreams:reviewStates.rows,reviewDocuments:reviewDocuments.rows,configured:!!process.env.ARCH_HUB_SERVICE_KEY,enabled:automaticIngest.enabled(),env:process.env});
    nationalCoverageCache={data,expiresAt:Date.now()+60000};
   })().finally(()=>{nationalCoverageLoading=null;});
   await nationalCoverageLoading;
  }
  res.json(nationalCoverageCache.data);
 }catch{res.status(500).json({error:'전국 지역별 수집 현황 조회 실패'});}
});
app.get('/api/review-notices',async(req,res)=>{
 try{
  const page=Math.max(1,Math.min(10000,parseInt(req.query.page,10)||1)),region=String(req.query.region||'').trim(),keyword=String(req.query.q||'').trim().slice(0,100);
  const aliases=regionAliases(region),args=[aliases,keyword],where="($1::text[]='{}'::text[] OR EXISTS(SELECT 1 FROM national_review_notice_regions nr WHERE nr.doc_id=national_review_notices.doc_id AND nr.region=ANY($1::text[]))) AND ($2::text='' OR title ILIKE '%'||$2||'%' OR publisher ILIKE '%'||$2||'%')";
  const count=await query('SELECT COUNT(*)::int n FROM national_review_notices WHERE '+where,args);
  const rows=await query(`SELECT doc_id,title,publisher,(SELECT string_agg(region,', ' ORDER BY region) FROM national_review_notice_regions nr WHERE nr.doc_id=national_review_notices.doc_id) AS publisher_region,published_date,index_url,CASE WHEN status='checked' THEN original_url ELSE NULL END AS original_url,status,last_checked_at,
    COALESCE((SELECT json_agg(json_build_object('id',p.id,'name',p.name)) FROM review_extract_files f JOIN review_extracted_projects rp ON rp.file_url=f.url JOIN projects p ON p.id=rp.project_id WHERE f.page_url=national_review_notices.original_url AND national_review_notices.status='checked' AND f.status='extracted' AND rp.is_current),'[]'::json) AS extracted_projects
    FROM national_review_notices WHERE ${where} ORDER BY published_date DESC,doc_id LIMIT 20 OFFSET $3`,[...args,(page-1)*20]);
  res.json({rows:rows.rows,total:count.rows[0].n,page,pageSize:20,note:'전국 지방정책정보 색인에 공개된 심의 문서입니다. 발행기관 지역은 현장 위치와 다르며, 문서 수는 프로젝트·참여업체 확보 건수가 아닙니다.'});
 }catch{res.status(500).json({error:'전국 심의 공개문서 조회 실패'});}
});
app.get('/api/review-notices/coverage',async(req,res)=>{
 try{
  const states=await query('SELECT id,region,index_count,archive_page,last_attempt_at,last_success_at,last_cycle_at,last_error FROM national_review_streams ORDER BY id');
  const counts=await query("SELECT nr.region AS publisher_region,COUNT(*)::int documents,COUNT(*) FILTER(WHERE n.status='checked')::int checked,COUNT(*) FILTER(WHERE n.status='error')::int failed FROM national_review_notices n LEFT JOIN national_review_notice_regions nr ON nr.doc_id=n.doc_id GROUP BY nr.region");
  res.json({streams:reviewStreams.map(s=>({...s,...states.rows.find(r=>r.id===s.id)})),counts:counts.rows,note:'전국 공개 색인 연결 상태입니다. 조회 성공이나 검색 결과 0건은 관할 전체 심의·현장·연락처 확보를 의미하지 않습니다.'});
 }catch{res.status(500).json({error:'전국 심의 연결 상태 조회 실패'});}
});
app.get('/api/review-extraction',async(req,res)=>{
 try{
  const files=await query(`SELECT f.url,f.page_url,f.name,f.format,f.status,f.record_count,f.last_checked_at,f.last_error,
    COALESCE((SELECT json_agg(json_build_object('id',p.id,'name',p.name)) FROM review_extracted_projects r JOIN projects p ON p.id=r.project_id WHERE r.file_url=f.url AND r.is_current),'[]'::json) AS projects
    FROM review_extract_files f ORDER BY f.last_checked_at DESC NULLS LAST,f.url LIMIT 30`);
  const counts=await query("SELECT status,COUNT(*)::int files,COALESCE(SUM(record_count),0)::int records FROM review_extract_files GROUP BY status");
  res.json({files:files.rows,counts:counts.rows,note:'현재 검증된 인천 건축경관공동위원회 PDF 서식을 자동 분석합니다. 한글·다른 PDF 서식은 미지원으로 구분하며 원문에 없는 업체·담당 연락처는 생성하지 않습니다.'});
 }catch{res.status(500).json({error:'심의 원문 분석 상태 조회 실패'});}
});
app.get('/api/ingestion/freshness',async(req,res)=>{
 try{
  const states=await query("SELECT source,last_success_at,last_attempt_at,next_due_at,last_error,CASE WHEN call_day=(NOW() AT TIME ZONE 'Asia/Seoul')::date THEN daily_calls ELSE 0 END AS daily_calls,call_day,lease_until FROM auto_ingest_state ORDER BY source");
  const coverage=await query(`SELECT COUNT(*) FILTER (WHERE enabled)::int AS regions,
   COUNT(*) FILTER (WHERE enabled AND last_cycle_at IS NOT NULL)::int AS completed_regions,
   MIN(last_cycle_at) FILTER (WHERE enabled) AS oldest_cycle,
   COUNT(*) FILTER (WHERE enabled AND last_error IS NOT NULL)::int AS failed_regions FROM auto_permit_regions`);
  const seoulReview=await query(`SELECT s.archive_page,s.archive_total,s.archive_completed_at,
   (SELECT COUNT(*)::int FROM seoul_review_posts) AS discovered_posts,
   (SELECT COUNT(*)::int FROM seoul_review_posts WHERE status='processed') AS checked_posts,
   (SELECT COUNT(*)::int FROM seoul_review_posts WHERE status='processed' AND supported_files=0) AS unsupported_posts,
   (SELECT COUNT(*)::int FROM seoul_review_files WHERE status='processed') AS processed_files,
   (SELECT COUNT(*)::int FROM seoul_review_files WHERE status='error') AS failed_files
   FROM seoul_review_state s WHERE id=1`);
  res.json({enabled:automaticIngest.enabled(),configured:{permits:!!process.env.ARCH_HUB_SERVICE_KEY,bids:!!process.env.G2B_SERVICE_KEY,awards:!!awardKey(),hub_construction:hubConstructionConfig().enabled,early:true,environment_review:true,seoul_review:true,national_review:true,review_extract:true},sources:states.rows,coverage:coverage.rows[0],seoulReview:seoulReview.rows[0],catalogDate:regionCatalogMeta.retrievedOn,
   note:'국토부는 내장된 전국 공식 지역코드로 순회 적재합니다. 지역 선택은 저장된 자료를 필터링하며, 지역별 수집 완료를 의미하지 않습니다. 처리량과 원천 반영 주기에 따라 지연될 수 있습니다.'});
 }catch{res.status(500).json({error:'자동 수집 현황 조회 실패'});}
});
async function start() {
  await initDb();
  await installRegionCatalog(query);
  if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    const email=String(process.env.ADMIN_EMAIL).trim().toLowerCase();
    const hash=await bcrypt.hash(String(process.env.ADMIN_PASSWORD),12);
    await query(`INSERT INTO users(email,password_hash,company_name,contact_name,role,status,approved_at)
      VALUES($1,$2,'BUILD SIGNAL 운영팀','관리자','admin','approved',NOW())
      ON CONFLICT(email) DO UPDATE SET password_hash=EXCLUDED.password_hash,role='admin',status='approved'`,[email,hash]);
  }
  const port = process.env.PORT || 10000;
  app.listen(port, () => {console.log(`BUILD SIGNAL listening on ${port}`);automaticIngest.start();awardCollector.start();awardServicesCollector.start();hubCollector.start();earlyCollector.start();directorySync.start();environmentCollector.start();seoulCollector.start();nationalReviewCollector.start();reviewExtractor.start();});
}
start().catch(e => { console.error("Startup failed:", e); process.exit(1); });
