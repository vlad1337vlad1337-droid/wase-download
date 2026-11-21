// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Wase Download contributors
//
// The single place for the paid plan. The site build (header button, paywall,
// legal pages) and the API (payments, renewals, limits) both import it, so a
// price or period change needs one edit here, a site build and an API restart.
// Existing subscribers keep the price stored with their subscription until
// they re-subscribe; announce a price change in advance (see the offer).
export const plan=Object.freeze({
 id:'unlimited',
 // Rubles per period, whole number.
 priceRub:199,
 // Billing period length in calendar months.
 periodMonths:1,
 currency:'RUB',
 // Free conversions per visitor before the paywall.
 freeConversions:5,
 // A failed renewal is retried at most once a day for this many days, then the
 // subscription lapses.
 retryDays:3
});

export const priceValue=(rub=plan.priceRub)=>Number(rub).toFixed(2);

// Adds calendar months and clamps to the last day (31 Jan + 1 month = 28/29 Feb).
export function addMonths(time,months=plan.periodMonths){
 const date=new Date(time),day=date.getUTCDate();
 date.setUTCDate(1);date.setUTCMonth(date.getUTCMonth()+months);
 const last=new Date(Date.UTC(date.getUTCFullYear(),date.getUTCMonth()+1,0)).getUTCDate();
 date.setUTCDate(Math.min(day,last));
 return date.getTime();
}
