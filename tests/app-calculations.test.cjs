const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const LoanAnalytics=require('../js/loan-analytics.js');

function appFunctions(){
  const source=fs.readFileSync('js/app.js','utf8').split('(async function init(){')[0];
  const context={console,URLSearchParams,location:{hostname:'localhost',search:'?qa=1'},localStorage:{getItem:()=>null},window:{},document:{documentElement:{dataset:{}}},LoanAnalytics};
  vm.createContext(context);
  vm.runInContext(source+'\nglobalThis.testApp={getCurrentMRR,rateOnDate,getFixedRatePeriod,buildFixedRateCard,buildForecastSVG,setState:value=>state=value};',context);
  return context.testApp;
}

test('MRR reference and floating rates preserve three decimal percent precision and zero',()=>{
  const app=appFunctions();
  app.setState({});
  assert.equal(app.getCurrentMRR(),6.575);
  assert.ok(Math.abs(app.rateOnDate('2029-03-09')-.05075)<1e-12);
  assert.equal(app.rateOnDate('2029-03-08'),.028);
  app.setState({currentMRR:0});
  assert.equal(app.getCurrentMRR(),0);
  assert.equal(app.rateOnDate('2029-03-09'),0);
  app.setState({currentMRR:6.6});
  assert.equal(app.getCurrentMRR(),6.6,'an explicit saved assumption is not silently replaced');
  for(const raw of [null,'',false,[],Infinity,-1,21]){
    app.setState({currentMRR:raw});
    assert.equal(app.getCurrentMRR(),6.575);
  }
});

test('forecast chart never labels a horizon endpoint or nonzero balance as paid off',()=>{
  const app=appFunctions();
  const actual=[{date:'2026-09-30',balance:1000000},{date:'2026-10-19',balance:1000000}];
  const plan=LoanAnalytics.projectPayoffPlan(1000000,2,'2026-10-19',()=>0);
  assert.equal(plan.remaining,998800);
  assert.equal(app.buildForecastSVG(actual,plan).includes('data-milestone="หมดหนี้"'),false);
  for(const [finite,balance,unpaidInterest] of [[false,0,0],[true,5,0],[true,0,100]]){
    const fake={finite,series:[{date:'2026-10-19',balance:1000000},{date:'2026-11-19',balance,unpaidInterest}]};
    assert.equal(app.buildForecastSVG(actual,fake).includes('data-milestone="หมดหนี้"'),false);
  }
  const paid={finite:true,series:[{date:'2026-10-19',balance:1000000},{date:'2026-11-19',balance:0,unpaidInterest:0}]};
  assert.equal(app.buildForecastSVG(actual,paid).includes('data-milestone="หมดหนี้"'),true);
});

test('fixed-rate countdown derives the inclusive end and calendar duration from the rate schedule',()=>{
  const app=appFunctions();
  const period=app.getFixedRatePeriod('2026-12-09');
  assert.equal(period.startDate,'2026-03-09');
  assert.equal(period.endDate,'2029-03-08');
  assert.equal(period.floatingStartDate,'2029-03-09');
  assert.equal(period.status,'active');
  assert.equal(period.monthsLeft,27);
  assert.equal(period.daysRemainder,0);
  assert.equal(period.duration,'2 ปี 3 เดือน');
  assert.ok(period.progress>25&&period.progress<26);
  assert.equal(app.getFixedRatePeriod('2026-12-10').duration,'2 ปี 3 เดือน','partial months use an explicitly approximate label');
});

test('fixed-rate countdown handles the start, final fixed day and floating-rate boundary',()=>{
  const app=appFunctions();
  const before=app.getFixedRatePeriod('2026-03-08');
  assert.equal(before.status,'upcoming');
  assert.equal(before.duration,'1 วัน');
  assert.equal(before.progress,0);
  const start=app.getFixedRatePeriod('2026-03-09');
  assert.equal(start.status,'active');
  assert.equal(start.duration,'3 ปี');
  assert.equal(start.progress,0);
  const last=app.getFixedRatePeriod('2029-03-08');
  assert.equal(last.status,'active');
  assert.equal(last.duration,'1 วัน');
  assert.ok(last.progress<100);
  for(const date of ['2029-03-09','2030-01-01']){
    const expired=app.getFixedRatePeriod(date);
    assert.equal(expired.status,'expired');
    assert.equal(expired.daysLeft,0);
    assert.equal(expired.progress,100);
    const html=app.buildFixedRateCard(date);
    assert.ok(html.includes('ครบช่วงคงที่แล้ว'));
    assert.ok(html.includes('อัตราคงที่เดิม'));
    assert.ok(!html.includes('เหลืออีกประมาณ'));
  }
});

test('fixed-rate countdown stays valid through leap days and month ends',()=>{
  const app=appFunctions();
  for(const date of ['2027-01-31','2028-02-28','2028-02-29','2028-03-01']){
    const period=app.getFixedRatePeriod(date);
    const expectedDays=(Date.parse('2029-03-09')-Date.parse(date))/86400000;
    assert.equal(period.daysLeft,expectedDays);
    assert.ok(period.daysRemainder>=0&&period.daysRemainder<32);
    assert.ok(period.progress>=0&&period.progress<=100);
    assert.ok(!period.duration.includes('NaN'));
  }
});
