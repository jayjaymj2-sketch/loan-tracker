const test = require('node:test');
const assert = require('node:assert/strict');
const Analytics = require('../js/loan-analytics.js');

const payments = [
  { id:'a', date:'2025-08-10', amount:20000, interest:4000, principalPaid:16000, balanceAfter:2000000 },
  { id:'b', date:'2026-07-23', amount:20000, interest:3200, principalPaid:16800, balanceAfter:1900000 },
  { id:'c', date:'2026-07-23', amount:15000, interest:0, principalPaid:15000, balanceAfter:1885000, source:'receipt-upload' },
  { id:'d', date:'2026-08-26', amount:20000, interest:3500, principalPaid:16500, balanceAfter:1868500 },
  { id:'e', date:'2026-08-26', amount:15000, interest:0, principalPaid:15000, balanceAfter:1853500 }
];

test('history order preserves newest insertion first for same-day payments', () => {
  const ordered = Analytics.orderPaymentEntries(payments).map(entry => entry.payment.id);
  assert.deepEqual(ordered, ['e','d','c','b','a']);
});

test('monthly summary combines multiple payments in the same month', () => {
  const summary = Analytics.summarizeMonth(payments, '2026-08-30', 48417);
  assert.equal(summary.paid, 35000);
  assert.equal(summary.principal, 31500);
  assert.equal(summary.interest, 3500);
  assert.equal(summary.count, 2);
  assert.ok(summary.pct > 72 && summary.pct < 73);
});

test('previous-month summary uses the last completed calendar month', () => {
  const summary = Analytics.summarizePreviousMonth(payments, '2026-09-09', 48417);
  assert.equal(summary.key, '2026-08');
  assert.equal(summary.paid, 35000);
  assert.equal(summary.principal, 31500);
  assert.equal(summary.interest, 3500);
});

test('previous-month summary crosses the year boundary', () => {
  const summary = Analytics.summarizePreviousMonth([{date:'2026-12-26',amount:40000,principalPaid:36000,interest:4000}], '2027-01-09', 40000);
  assert.equal(summary.key, '2026-12');
  assert.equal(summary.paid, 40000);
  assert.equal(summary.goalMet, true);
});

test('twelve-month series includes empty calendar months in order', () => {
  const series = Analytics.buildMonthlySeries(payments, '2026-08-30', 12);
  assert.equal(series.length, 12);
  assert.equal(series[0].key, '2025-09');
  assert.equal(series.at(-1).key, '2026-08');
  assert.equal(series.at(-1).amount, 35000);
});

test('monthly average uses the latest twelve completed months that have payments', () => {
  const stats = Analytics.getMonthlyPaymentStats(payments, 12, '2026-09-09');
  assert.deepEqual(stats.allMonthKeys, ['2025-08','2026-07','2026-08']);
  assert.equal(stats.average, 30000);
});

test('monthly average excludes payments from the current incomplete month and future months', () => {
  const entries = payments.concat([
    {date:'2026-09-01',amount:5000},
    {date:'2026-10-01',amount:90000}
  ]);
  const stats = Analytics.getMonthlyPaymentStats(entries, 2, '2026-09-09');
  assert.deepEqual(stats.allMonthKeys, ['2025-08','2026-07','2026-08','2026-09','2026-10']);
  assert.deepEqual(stats.completedMonthKeys, ['2025-08','2026-07','2026-08']);
  assert.deepEqual(stats.basisKeys, ['2026-07','2026-08']);
  assert.equal(stats.average, 35000);
  assert.equal(stats.basisMonths, 2);
});

test('annual interest summary uses certified years and actual later payments', () => {
  const certified = [{year:2025,amount:90000,source:'certificate'}];
  const summary = Analytics.buildAnnualInterestSummary(certified,payments,2025,value=>value);
  assert.equal(summary.length, 2);
  assert.equal(summary[1].year, 2026);
  assert.equal(summary[1].amount, 6700);
  assert.equal(summary[1].paymentCount, 4);
  assert.equal(summary[1].lastPaymentDate, '2026-08-26');
});

test('year-to-date comparison uses the same cutoff in the previous year', () => {
  const comparison = Analytics.compareInterestYTD(payments, 2026, '2026-08-26');
  assert.equal(comparison.currentAmount, 6700);
  assert.equal(comparison.previousAmount, 4000);
  assert.equal(comparison.delta, 2700);
  assert.ok(comparison.projected > comparison.currentAmount);
});

test('history filters find extra-principal and receipt payments', () => {
  const entries = Analytics.orderPaymentEntries(payments).map(entry=>({
    ...entry,
    payment:{...entry.payment,searchText:entry.payment.date==='2026-08-26'?'26 ส.ค. 2569':''}
  }));
  assert.deepEqual(Analytics.filterPaymentEntries(entries,{type:'extra'},[]).map(entry=>entry.payment.id),['e','c']);
  assert.deepEqual(Analytics.filterPaymentEntries(entries,{type:'receipt'},[]).map(entry=>entry.payment.id),['c']);
  assert.deepEqual(Analytics.filterPaymentEntries(entries,{query:'15000'},[]).map(entry=>entry.payment.id),['e','c']);
  assert.deepEqual(Analytics.filterPaymentEntries(entries,{query:'26 ส.ค. 2569'},[]).map(entry=>entry.payment.id),['e','d']);
});

test('fixed-rate payoff rejects payments below monthly interest', () => {
  const impossible = Analytics.projectPayoffFixedRate(1000000,1000,0.12);
  assert.equal(impossible.finite,false);
  const possible = Analytics.projectPayoffFixedRate(1000000,50000,0.03);
  assert.equal(possible.finite,true);
  assert.ok(possible.months > 20 && possible.months < 24);
  assert.ok(possible.totalInterest > 0);
});

test('three payoff scenarios preserve low, base, high risk ordering', () => {
  const scenarios = Analytics.buildPayoffScenarios(1800000,48000,'2026-08-30',()=>0.028);
  assert.deepEqual(scenarios.map(item=>item.id),['low','base','high']);
  assert.ok(scenarios[0].totalInterest < scenarios[1].totalInterest);
  assert.ok(scenarios[1].totalInterest < scenarios[2].totalInterest);
  assert.ok(scenarios[0].months <= scenarios[1].months);
  assert.ok(scenarios[1].months <= scenarios[2].months);
});

test('payoff interest includes accrued interest once without compounding and caps final principal',()=>{
  const plan=Analytics.projectPayoffPlan(1000,600,'2026-01-31',()=>0.12,{accruedInterest:10});
  assert.equal(plan.finite,true);
  assert.equal(plan.months,2);
  assert.ok(Math.abs(plan.totalInterest-24.2)<0.000001);
  assert.equal(plan.series[1].balance,420);
  assert.equal(plan.remaining,0);
  assert.equal(plan.series[1].date,'2026-02-28');
  assert.equal(plan.payoffDate,'2026-03-31');
  assert.deepEqual(Analytics.summarizePayoffInterest(100,plan),{paid:100,remaining:24.2,total:124.2,finite:true});
});

test('more monthly principal or a lump sum reduces projected interest but not historical paid interest',()=>{
  const plan=payment=>Analytics.projectPayoffPlan(1800000,payment,'2026-10-19',()=>0.028,{accruedInterest:1000});
  const baseline=plan(40000),faster=plan(80000);
  const lump=Analytics.projectPayoffPlan(1800000,40000,'2026-10-19',()=>0.028,{lumpSum:100000,accruedInterest:1000});
  assert.ok(faster.totalInterest<baseline.totalInterest);
  assert.ok(lump.totalInterest<baseline.totalInterest);
  for(const projection of [baseline,faster,lump]) assert.equal(Analytics.summarizePayoffInterest(123456.78,projection).paid,123456.78);
});

test('rate changes affect the remaining interest and a full principal payoff only owes accrued interest',()=>{
  const changed=Analytics.projectPayoffPlan(1000,600,'2026-01-31',date=>date<'2026-03-01'?0.12:0.24,{accruedInterest:10});
  assert.ok(Math.abs(changed.totalInterest-28.4)<0.000001);
  const paidNow=Analytics.projectPayoffPlan(1000,0,'2026-01-31',()=>0.12,{lumpSum:2000,accruedInterest:10});
  assert.equal(paidNow.appliedLump,1000);
  assert.equal(paidNow.months,0);
  assert.equal(paidNow.totalInterest,10);
  const zeroRate=Analytics.projectPayoffPlan(1000,300,'2026-01-31',()=>0);
  assert.equal(zeroRate.months,4);
  assert.equal(zeroRate.totalInterest,0);
});

test('non-amortizing or horizon-limited plans never show a misleading finite total',()=>{
  const impossible=Analytics.projectPayoffPlan(1000000,1000,'2026-10-19',()=>0.12);
  const tooLong=Analytics.projectPayoffPlan(1000,1,'2026-10-19',()=>0,{maxMonths:600});
  for(const plan of [impossible,tooLong]){
    assert.equal(plan.finite,false);
    assert.deepEqual(Analytics.summarizePayoffInterest(100,plan),{paid:100,remaining:null,total:null,finite:false});
  }
  const repaid=Analytics.projectPayoffPlan(0,0,'2026-10-19',()=>0.12);
  assert.deepEqual(Analytics.summarizePayoffInterest(100,repaid),{paid:100,remaining:0,total:100,finite:true});
});

test('a first payment below accrued interest carries the unpaid amount without capitalization',()=>{
  const plan=Analytics.projectPayoffPlan(1000,600,'2026-01-31',()=>0,{accruedInterest:700});
  assert.equal(plan.finite,true);
  assert.equal(plan.months,3);
  assert.equal(plan.totalInterest,700);
  assert.equal(plan.series[1].balance,1000);
  assert.equal(plan.series[1].unpaidInterest,100);
  assert.equal(plan.series[2].balance,500);
  assert.equal(plan.unpaidInterest,0);
  assert.equal(plan.remaining,0);
});

test('unpaid interest never earns interest and can be repaid after rates fall',()=>{
  const plan=Analytics.projectPayoffPlan(1000,600,'2026-01-31',()=>0.12,{accruedInterest:700});
  assert.equal(plan.finite,true);
  assert.equal(plan.months,3);
  assert.equal(plan.series[1].balance,1000);
  assert.equal(plan.series[1].unpaidInterest,110);
  assert.equal(plan.series[2].balance,520);
  assert.ok(Math.abs(plan.totalInterest-725.2)<1e-8);
  const falling=Analytics.projectPayoffPlan(1000,5,'2026-01-31',date=>date<'2026-03-01'?0.12:0);
  assert.equal(falling.finite,true);
  assert.equal(falling.months,202);
  assert.equal(falling.totalInterest,10);
});

test('insufficient-interest plans stay bounded and preserve separate interest debt',()=>{
  const plan=Analytics.projectPayoffPlan(1000,5,'2026-01-31',()=>0.12,{maxMonths:3});
  assert.equal(plan.finite,false);
  assert.equal(plan.payoffDate,'');
  assert.equal(plan.series.length,4);
  assert.equal(plan.remaining,1000);
  assert.equal(plan.unpaidInterest,15);
});

test('regular-payment projections retain the independently checked totals after the arrears fix',()=>{
  const principal=1693062.99,monthly=660200/12;
  const accruedInterest=principal*.028/365*19;
  for(const [mrr,expected] of [[6.6,69640.81],[6.575,69629.08]]){
    const plan=Analytics.projectPayoffPlan(principal,monthly,'2026-10-19',date=>date<'2029-03-09'?.028:mrr/100-.015,{accruedInterest});
    assert.equal(plan.months,33);
    assert.equal(plan.payoffDate,'2029-07-19');
    assert.equal(Analytics.summarizePayoffInterest(1139077.11,plan).remaining,expected);
    assert.equal(plan.unpaidInterest,0);
  }
});

test('monthly reminder warns near due date and when goal is missed', () => {
  const nearDue=Analytics.evaluateMonthlyReminder(payments,'2026-08-24',48000,{dueEnabled:true,dueDay:26,goalEnabled:true});
  assert.equal(nearDue.alerts[0].id,'due');
  const missed=Analytics.evaluateMonthlyReminder(payments,'2026-08-30',48000,{dueEnabled:true,dueDay:26,goalEnabled:true});
  assert.ok(missed.alerts.some(alert=>alert.id==='goal'));
});

test('reconciliation compares against latest payment on or before statement date', () => {
  const result=Analytics.reconcileBalance(payments,'2026-08-27',1853500);
  assert.equal(result.referenceDate,'2026-08-26');
  assert.equal(result.difference,0);
  assert.equal(result.matches,true);
});

test('joint borrower tax report divides the combined deduction cap across three people', () => {
  const report=Analytics.buildJointBorrowerTaxReport([{year:2026,amount:120000,certified:true,source:'certificate'}],2026,['พ่อ','แม่','ลูก'],100000);
  assert.equal(report.interestTotal,120000);
  assert.equal(report.eligibleTotal,100000);
  assert.equal(report.overCap,20000);
  assert.deepEqual(report.borrowers.map(person=>person.amount),[33333.34,33333.33,33333.33]);
  assert.equal(report.borrowers.reduce((sum,person)=>sum+person.amount,0),100000);
});

test('joint borrower tax report uses actual interest when it is below the cap', () => {
  const report=Analytics.buildJointBorrowerTaxReport([{year:2026,amount:41145.19,certified:false,source:'actual'}],2026,['พ่อ','แม่','ลูก'],100000);
  assert.equal(report.eligibleTotal,41145.19);
  assert.equal(report.overCap,0);
  assert.equal(Math.round(report.borrowers.reduce((sum,person)=>sum+person.amount,0)*100)/100,41145.19);
});
