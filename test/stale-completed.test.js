const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {SALES_WINDOW_SQL}=require('../src/project-search-options');
async function database(){
 const {PGlite}=require('@electric-sql/pglite'),db=new PGlite();await db.waitReady;
 const query=async(sql,args=[])=>args.length?db.query(sql,args):(await db.exec(sql)).at(-1)||{rows:[]};
 const src=fs.readFileSync(require.resolve('../src/db'),'utf8'),ctx={query};vm.createContext(ctx);vm.runInContext(src.slice(src.indexOf('async function initDb'),src.indexOf('async function transaction')),ctx);await ctx.initDb();return {db,query};
}
test('sales window excludes completed projects and permits older than one year',async()=>{
 const {query}=await database();
 await query(`INSERT INTO projects(source,external_id,name,stage,permit_date) VALUES
  ('arch_hub_permit','permit-old','3년 전 허가','PERMIT',CURRENT_DATE - INTERVAL '3 years'),
  ('arch_hub_permit','permit-recent','6개월 전 허가','PERMIT',CURRENT_DATE - INTERVAL '6 months'),
  ('arch_hub_permit','completed-recent','6개월 전 허가 준공','COMPLETED',CURRENT_DATE - INTERVAL '6 months'),
  ('arch_hub_permit','started-old','2년 전 허가 착공','STARTED',CURRENT_DATE - INTERVAL '2 years'),
  ('g2b_bid','undated','허가일 미상','BID',NULL)`);
 const rows=(await query(`SELECT p.name FROM projects p WHERE ${SALES_WINDOW_SQL}`)).rows.map(r=>r.name).sort();
 assert.deepEqual(rows,['6개월 전 허가','허가일 미상'].sort());
});
