import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HOMEPAGE_UNLIMITED,
  DASHBOARD_UNLIMITED,
  acceptsCheckoutTerm,
  paygBase,
  trackingCharge,
  unlimitedBase,
} from '../lib/billing-schema.js';
import { canManageAchievements } from '../lib/achievements.js';

const unlimited = { base_price: 5999 };
const tracking = { base_price: 3999 };

test('homepage Unlimited is 3, 6, and 12 months only', () => {
  assert.deepEqual(HOMEPAGE_UNLIMITED.map((row) => row.months), [3, 6, 12]);
  assert.equal(unlimitedBase(unlimited, 3, 'homepage'), 5999 * 3);
  assert.equal(unlimitedBase(unlimited, 6, 'homepage'), Math.round(5999 * 6 * 0.95 * 100) / 100);
  assert.equal(unlimitedBase(unlimited, 12, 'homepage'), Math.round(5999 * 12 * 0.95 * 100) / 100);
  assert.equal(unlimitedBase(unlimited, 1, 'homepage'), null);
  assert.equal(HOMEPAGE_UNLIMITED.some((row) => row.label.includes('Pay-As-You-Go')), false);
  assert.equal(acceptsCheckoutTerm({ channel: 'homepage', planId: 'saas_unlimited', months: 1 }), false);
  assert.equal(acceptsCheckoutTerm({ channel: 'homepage', planId: 'track_1m', months: 1 }), true);
});

test('dashboard Unlimited and Payment Tracking have no discount', () => {
  assert.deepEqual(DASHBOARD_UNLIMITED.map((row) => row.months), [1, 2, 3, 4, 5, 6, 12]);
  for (const row of DASHBOARD_UNLIMITED) {
    assert.equal(row.discount, 0);
    assert.equal(unlimitedBase(unlimited, row.months, 'dashboard'), 5999 * row.months);
  }
  assert.equal(trackingCharge(tracking), 3999);
  assert.equal(paygBase({ bid_tiers: { one: 100, two_to_five: 80 } }, 2), 160);
});

test('only MD and ADMIN can manage achievements', () => {
  assert.equal(canManageAchievements({ role: 'MD' }), true);
  assert.equal(canManageAchievements({ role: 'ADMIN' }), true);
  assert.equal(canManageAchievements({ role: 'GM' }), false);
  assert.equal(canManageAchievements({ role: 'BO_TL' }), false);
  assert.equal(canManageAchievements({ role: 'CLIENT' }), false);
  assert.equal(canManageAchievements(null), false);
});
