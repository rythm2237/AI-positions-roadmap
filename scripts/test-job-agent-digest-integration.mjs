import assert from 'node:assert/strict';
import test from 'node:test';
import {build} from 'esbuild';
import {writeFileSync} from 'node:fs';
const result=await build({stdin:{contents:'export { sendDueDailyJobDigests } from "./src/lib/job-agent/dailyDigestReporting.ts"; export { verifyJobEmailActionToken } from "./src/lib/job-agent/emailActionToken.ts";',resolveDir:process.cwd()},bundle:true,write:false,platform:'node',format:'esm',plugins:[{name:'server-only-test',setup(b){b.onResolve({filter:/^server-only$/},()=>({path:'empty',namespace:'test'}));b.onLoad({filter:/.*/,namespace:'test'},()=>({contents:'',loader:'js'}));}}]});
const {sendDueDailyJobDigests,verifyJobEmailActionToken}=await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
process.env.SUPABASE_URL='https://database.test';process.env.SUPABASE_SECRET_KEY='test-not-a-real-key';process.env.RESEND_API_KEY='test-not-a-real-key';process.env.JOB_ACTION_SECRET='synthetic-key-only-for-tests';
const good={id:'job-1',user_id:'user-1',role:'Junior Automation Specialist',company:'Example',location:'Berlin',country:'Germany',fit_score:84,status:'recommended',recommendation:'prepare',eligibility_status:'eligible',verification_status:'verified',eligibility_version:'career-gate-v1',decision_classification:'good_match',decision_status:'pending',job_url:'https://employer.test/jobs/1',discovered_at:'2026-10-14T10:00:00Z',fit_explanation:{career:{track:'AI automation',seniority:'junior',requiredYears:0,transition:true}},strengths:['Power Platform project evidence'],gaps:[]};
const agent={id:'agent-1',user_id:'user-1',status:'active',report_frequency:'daily',notification_channels:['email'],timezone:'Europe/Budapest',strong_match_threshold:95,minimum_match_score:68,include_stretch:false};
async function simulate(jobs, reviewJobIds=[], recommendedJobIds=[], mode, additionalRuns=[]) {
 const sent=[],ledger=[];const realFetch=globalThis.fetch;
 globalThis.fetch=async (url,init={})=>{
  url=String(url);
  if(url==='https://api.resend.com/emails'){sent.push(JSON.parse(init.body));return Response.json({id:'test-delivery'});}
  if(!url.startsWith('https://database.test/rest/v1/')) throw new Error(`Unexpected network: ${url}`);
  const path=url.split('/rest/v1/')[1];
  if(path.startsWith('job_agents?')){
   if (mode) assert.match(path, /&user_id=eq.user-1$/);
   return Response.json([agent]);
  }
  if(path.startsWith('profiles?'))return Response.json([{id:'user-1',email:'synthetic@example.test',name:'Test'}]);
  if(path.startsWith('job_opportunities?')){
   const params = new URLSearchParams(path.split('?')[1]);
   const field = params.has('verified_at') ? 'verified_at' : params.has('updated_at') ? 'updated_at' : 'discovered_at';
   assert.equal(params.get('agent_id'),'eq.agent-1');
   const start = params.get(field).replace(/^gte?\./, '');
   return Response.json(jobs.filter(job => (job[field] ?? (field === 'verified_at' && job.verification_status === 'verified' ? job.discovered_at : '')) > start));
  }
  if(path.startsWith('job_search_runs?'))return Response.json([{provider_records:187,deduplicated_count:80,unverified_count:27,blocked_count:53,provider_summary:{attemptsByStatus:{provider_error:5,rate_limit:2},searchFunnel:{verifiedActive:19,verificationPending:12,verificationErrorCounts:{HTTP_429:1,SOURCE_ACCESS_BLOCKED:10},genericListingsExcluded:2}}}, ...additionalRuns]);
  if(path.startsWith('job_saved_jobs?'))return Response.json([]);
  if(path.startsWith('job_agent_reports?')&&path.includes('select=summary'))return Response.json([{summary:{reviewJobIds,recommendedJobIds}}]);
  if(path==='job_agent_reports'&&init.method==='POST'){ledger.push(JSON.parse(init.body));return Response.json([{id:'report-1'}]);}
  if(path.startsWith('job_agent_reports?')&&init.method==='PATCH'){ledger.push(JSON.parse(init.body));return Response.json([]);}
  if(path.startsWith('job_agent_reports?'))return Response.json([]);
  throw new Error(`Unexpected path ${path}`);
 };
 try {const outcome=await sendDueDailyJobDigests(new Date('2026-10-14T15:00:00Z'), mode);return {outcome,sent,ledger};}finally{globalThis.fetch=realFetch;}
}
test('Daily orchestration excludes senior, pending and legacy jobs, preserves signed actions and groups transition roles',async()=>{
 const run=await simulate([good,{...good,id:'job-2',role:'Senior AI Architect',eligibility_status:'blocked'}, {...good,id:'job-3',role:'Pending AI vacancy',verification_status:'unverified'}, {...good,id:'job-4',role:'Legacy scoring vacancy',eligibility_version:'hard-gate-v4'}]);
 assert.equal(run.outcome.sent,1);assert.equal(run.sent.length,1);
 const html=run.sent[0].html;
 if(process.env.JOB_DIGEST_PREVIEW_PATH) writeFileSync(process.env.JOB_DIGEST_PREVIEW_PATH,html.replace('<body ', '<body ').replace('<div style="width:100%;', '<p style="padding:12px;text-align:center">Synthetic preview — action links use a test signature.</p><div style="width:100%;'));
 assert.match(html,/Career Transition Opportunities/);assert.match(html,/Junior Automation Specialist/);assert.doesNotMatch(html,/Senior AI Architect|Legacy scoring vacancy/);
 assert.match(html,/Promising jobs awaiting verification[\s\S]*Pending AI vacancy[\s\S]*Vacancy availability unconfirmed/);
 assert.deepEqual(run.ledger[0].summary.pendingJobIds,['job-3']);
 const tokens=[...html.matchAll(/\/job-action\/([A-Za-z0-9_.-]+)/g)].map(m=>verifyJobEmailActionToken(m[1]));assert.ok(tokens.some(t=>t?.action==='save'));assert.ok(tokens.some(t=>t?.action==='not_relevant'));assert.ok(tokens.every(t=>t.userId==='user-1'&&t.jobId==='job-1'));
 assert.equal(run.ledger[0].summary.recommended,1);
 assert.equal(run.ledger[0].summary.strongMatches,0);
 assert.match(html,/>0<\/strong><span[^>]*>High match<\/span>/);
});
test('No-match digest is truthful and does not pad results',async()=>{
 const run=await simulate([{...good,eligibility_status:'blocked'}]);assert.match(run.sent[0].subject,/No suitable/);assert.match(run.sent[0].html,/No new opportunities cleared all recommendation checks/);assert.match(run.sent[0].html,/27 candidate\(s\) need eligibility or verification review/);assert.match(run.sent[0].html,/187 provider records received/);assert.equal(run.ledger[0].summary.unverified,27);assert.doesNotMatch(run.sent[0].html,/Junior Automation Specialist/);
});

test('Verified eligible lower-score roles appear only in separately labelled review section',async()=>{
 const review={...good,id:'review-1',role:'AI Automation Specialist',fit_score:54,status:'discovered',recommendation:'review',decision_classification:'worth_reviewing'};
 const other={...good,id:'review-2',role:'Digital Solutions & AI Automation Specialist',fit_score:48,status:'discovered',recommendation:'review',decision_classification:'stretch'};
 const run=await simulate([review,other,{...review,id:'blocked',role:'Blocked Analyst',eligibility_status:'blocked'},{...review,id:'pending',role:'Unverified Analyst',verification_status:'unverified'},{...review,id:'weak',role:'Weak Analyst',fit_score:24}]);
 assert.equal(run.outcome.sent,1);
 assert.match(run.sent[0].subject,/2 verified opportunities to review/);
 assert.match(run.sent[0].html,/Verified opportunities worth reviewing/);
 assert.match(run.sent[0].html,/fit is below your recommendation threshold/);
 assert.match(run.sent[0].html,/AI Automation Specialist/);
 assert.match(run.sent[0].html,/Digital Solutions &amp; AI Automation Specialist/);
 assert.doesNotMatch(run.sent[0].html,/Blocked Analyst|Unverified Analyst|Weak Analyst/);
 assert.equal(run.ledger[0].summary.recommended,0);
 assert.equal(run.ledger[0].summary.verifiedForReview,2);
 assert.equal(run.ledger[0].summary.verified,19);
 assert.equal(run.ledger[0].summary.verifiedInDigest,2);
 assert.match(run.sent[0].html,/>2<\/strong><span[^>]*>Verified in digest<\/span>/);
 assert.match(run.sent[0].html,/19 verified active · 12 awaiting verification/);
 assert.match(run.sent[0].html,/11 verification errors/);
 assert.match(run.sent[0].text,/Excluded 2 search\/listing pages/);
});

test('Recently verified low-fit vacancy is only delivered once across daily digests',async()=>{
 const review={...good,id:'review-prev',role:'AI Automation Specialist',fit_score:54,status:'discovered',recommendation:'review',decision_classification:'worth_reviewing'};
 const run=await simulate([review],['review-prev']);
 assert.equal(run.outcome.sent,1);
 assert.match(run.sent[0].subject,/No suitable new opportunities/);
 assert.doesNotMatch(run.sent[0].html,/Verified opportunities worth reviewing/);
 assert.equal(run.ledger[0].summary.verifiedForReview,0);
 assert.deepEqual(run.ledger[0].summary.reviewJobIds,[]);
});

test('Verified vacancies with unresolved eligibility appear only in review', async () => {
  const job = { ...good, role: 'Warehouse Flow Planner', status: 'discovered',
    eligibility_status: 'unverified', recommendation: 'review', decision_classification: 'worth_reviewing' };
  const run = await simulate([job]);
  assert.equal(run.outcome.sent, 1);
  assert.match(run.sent[0].html, /Warehouse Flow Planner/);
  assert.match(run.sent[0].html, /Vacancy verified · Eligibility needs review/);
  assert.doesNotMatch(run.sent[0].html, /Career Transition Opportunities/);
});

test('A vacancy discovered earlier enters the digest when newly verified, and does not repeat after delivery', async () => {
 const delayed = {...good, discovered_at:'2026-09-10T10:00:00Z', verified_at:'2026-10-14T11:00:00Z'};
 const run = await simulate([delayed]);
 assert.equal(run.ledger[0].summary.found, 0);
 assert.deepEqual(run.ledger[0].summary.recommendedJobIds, ['job-1']);
 assert.match(run.sent[0].html, /Junior Automation Specialist/);
 const repeated = await simulate([delayed], [], ['job-1']);
 assert.equal(repeated.ledger[0].summary.recommended, 0);
 assert.doesNotMatch(repeated.sent[0].html, /Junior Automation Specialist/);
});

test('Public feed role matching ignores incidental description words and prefers specialist titles', async () => {
 const compiled = await build({stdin:{contents:'export { publicFeedProviders } from "./src/lib/job-agent/providers/publicFeeds";',resolveDir:process.cwd()},bundle:true,write:false,platform:'node',format:'esm',plugins:[{name:'server-only-test',setup(b){b.onResolve({filter:/^server-only$/},()=>({path:'empty',namespace:'test'}));b.onLoad({filter:/.*/,namespace:'test'},()=>({contents:'',loader:'js'}));}}]});
 const {publicFeedProviders} = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
 const fields = {company_name:'Example',location:'Berlin',description:'Use analytics, AI automation and business solutions as needed.'};
 const fixtures = [
  {...fields,slug:'sales',title:'Enterprise Account Executive',url:'https://example.test/jobs/sales'},
  {...fields,slug:'finance',title:'Junior Finance Manager',url:'https://example.test/jobs/finance'},
  {...fields,slug:'automation',title:'Junior AI Automation Specialist',url:'https://example.test/jobs/automation'},
  {...fields,slug:'inventory',title:'Inventory Specialist',url:'https://example.test/jobs/inventory'},
 ];
 const original = globalThis.fetch;
 globalThis.fetch = async () => Response.json({data:fixtures});
 try {
  const provider = publicFeedProviders().find(source=>source.name==='Arbeitnow');
  const input = {country:'Germany',query:'Junior AI Automation Specialist',limit:10,correlationId:'test'};
  assert.deepEqual((await provider.search(input)).jobs.map(job=>job.externalId), ['automation']);
  assert.deepEqual((await provider.search({...input,query:'Supply Chain Planner'})).jobs.map(job=>job.externalId), ['inventory']);
 } finally {
  globalThis.fetch = original;
 }
});

test('Test digest goes only to the authenticated address with direct links and a separate delivery record', async () => {
 const verified = {...good, job_url:'https://remote.test/jobs', source_url:'https://employer.test/jobs/official-123'};
 const pending = {...good, id:'pending-1', role:'Supply Planner', source:'Direct:Example',
   source_url:'https://employer.test/jobs/pending-123', verification_status:'partially_verified',
   eligibility_status:'unverified', fit_score:51, updated_at:'2026-10-14T10:00:00Z'};
 const run = await simulate([verified,pending], [], [], {userId:'user-1', email:'confirmed@example.test'});
 assert.equal(run.outcome.sent,1);
 assert.deepEqual(run.sent[0].to,['confirmed@example.test']);
 assert.match(run.sent[0].subject,/^\[TEST\]/);
 assert.match(run.sent[0].html,/href="https:\/\/employer.test\/jobs\/official-123"/);
 assert.match(run.sent[0].html,/href="https:\/\/employer.test\/jobs\/pending-123"/);
 assert.match(run.sent[0].text,/Open listing: https:\/\/employer.test\/jobs\/official-123/);
 assert.doesNotMatch(run.sent[0].html,/https:\/\/remote.test\/jobs/);
 assert.equal(run.ledger[0].delivery_channel,'email_test');
});

test('Generic and unsafe listing URLs fall back to the authenticated job details', async () => {
 const run = await simulate([{...good,source_url:'https://employer.test/job/searchresults?q=AI',application_url:'javascript:alert(1)',job_url:'https://employer.test/jobs'}]);
 assert.match(run.sent[0].html,/href="https:\/\/www.airolepath.com\/job-agent\/jobs\/job-1"/);
 assert.doesNotMatch(run.sent[0].html,/searchresults|javascript:|Open job listing/);
});

test('Test digest can demonstrate a recently verified listing included in an earlier daily email', async () => {
 const review = {...good,id:'review-prev',status:'discovered',fit_score:53,recommendation:'review',decision_classification:'worth_reviewing'};
 const run = await simulate([review], ['review-prev'], [], {userId:'user-1',email:'confirmed@example.test'});
 assert.deepEqual(run.ledger[0].summary.reviewJobIds, ['review-prev']);
 assert.match(run.sent[0].html, /past seven days/);
});

test('Digest totals include earlier runs and label the latest run separately', async () => {
 const run = await simulate([], [], [], undefined, [{provider_records:100,deduplicated_count:74,unverified_count:8,blocked_count:12}]);
 assert.equal(run.ledger[0].summary.searchStats.runCount,2);
 assert.equal(run.ledger[0].summary.searchStats.reviewed,154);
 assert.equal(run.ledger[0].summary.searchStats.received,287);
 assert.match(run.sent[0].html,/154 evaluated/);
 assert.match(run.sent[0].html,/Latest run: 19 verified active/);
 assert.ok(run.sent[0].html.indexOf('Recommended opportunities') < run.sent[0].html.indexOf('Search transparency'));
});
