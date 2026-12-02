const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {COMPLETED_EXCLUDED_SQL}=require('../src/project-search-options');
async function database(){
 const {PGlite}=require('@electric-sql/pglite'),db=new PGlite();await db.waitReady;
 const query=async(sql,args=[])=>args.length?db.query(sql,args):(await db.exec(sql)).at(-1)||{rows:[]};
 const src=fs.readFileSync(require.resolve('../src/db'),'utf8'),ctx={query};vm.createContext(ctx);vm.runInContext(src.slice(src.indexOf('async function initDb'),src.indexOf('async function transaction')),ctx);await ctx.initDb();return {db,query};
}
test('completed projects are excluded from sales lists',async()=>{
 const {query}=await database();
 await query(`INSERT INTO projects(source,external_id,name,stage,completion_date) VALUES
  ('arch_hub_permit','old','2년 전 준공','COMPLETED',CURRENT_DATE - INTERVAL '2 years'),
  ('arch_hub_permit','recent','6개월 전 준공','COMPLETED',CURRENT_DATE - INTERVAL '6 months'),
  ('arch_hub_permit','permit','인허가','PERMIT',NULL),
  ('arch_hub_permit','started','착공','STARTED',NULL),
  ('arch_hub_permit','undated','준공일 미상','COMPLETED',NULL)`);
 const rows=(await query(`SELECT p.name FROM projects p WHERE ${COMPLETED_EXCLUDED_SQL}`)).rows.map(r=>r.name).sort();
 assert.deepEqual(rows,['인허가','착공'].sort());
});
