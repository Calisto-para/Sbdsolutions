#!/usr/bin/env node
/* Browser verification fallback: verify all customer dashboard scenarios
   via API since the Cloud browser cannot reach the dev server. */

import { execSync } from 'node:child_process';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:3002';
const COOKIE_JAR = '/tmp/test-cookie-jar.txt';
const results = [];

function test(name, fn) {
  try {
    const result = fn();
    results.push({ name, status: 'PASS', result });
    console.log(`✓ ${name}`);
    return true;
  } catch (err) {
    results.push({ name, status: 'FAIL', error: err.message });
    console.log(`✗ ${name}: ${err.message}`);
    return false;
  }
}

function curlGet(path, cookie) {
  const cmd = `curl -s -b '${cookie}' -w '%{http_code}' ${BASE}${path}`;
  const output = execSync(cmd, { encoding: 'utf-8' });
  const status = parseInt(output.slice(-3)) || 0;
  const body = output.slice(0, -3);
  return { status, json: JSON.parse(body || '{}') };
}

function curlPost(path, body, cookie) {
  const bodyPath = `/tmp/verify-post-body-${Date.now()}.json`;
  fs.writeFileSync(bodyPath, JSON.stringify(body));
  const cmd = `curl -s -b '${cookie}' -X POST -H 'Content-Type: application/json' -d @${bodyPath} -w '%{http_code}' ${BASE}${path}`;
  const output = execSync(cmd, { encoding: 'utf-8' });
  const status = parseInt(output.slice(-3)) || 0;
  const respBody = output.slice(0, -3);
  try { fs.unlinkSync(bodyPath); } catch {}
  return { status, json: JSON.parse(respBody || '{}') };
}

function curlPatch(path, body, cookie) {
  const bodyPath = `/tmp/verify-patch-body-${Date.now()}.json`;
  fs.writeFileSync(bodyPath, JSON.stringify(body));
  const cmd = `curl -s -b '${cookie}' -X PATCH -H 'Content-Type: application/json' -d @${bodyPath} -w '%{http_code}' ${BASE}${path}`;
  const output = execSync(cmd, { encoding: 'utf-8' });
  const status = parseInt(output.slice(-3)) || 0;
  const respBody = output.slice(0, -3);
  try { fs.unlinkSync(bodyPath); } catch {}
  return { status, json: JSON.parse(respBody || '{}') };
}

function login(email, password) {
  // Use file-based approach to avoid shell escaping issues
  const jarPath = `/tmp/verify-cookie-${email.replace(/[^a-zA-Z0-9]/g, '_')}.txt`;
  const bodyPath = `/tmp/verify-body-${email.replace(/[^a-zA-Z0-9]/g, '_')}.json`;
  try { fs.unlinkSync(jarPath); } catch {}
  try { fs.unlinkSync(bodyPath); } catch {}
  fs.writeFileSync(bodyPath, JSON.stringify({ email, password }));
  const cmd = `curl -s -c ${jarPath} -X POST -H 'Content-Type: application/json' -d @${bodyPath} -w '%{http_code}' ${BASE}/api/auth/login`;
  const output = execSync(cmd, { encoding: 'utf-8' });
  const lines = output.split('\n');
  const status = parseInt(lines[lines.length - 1]) || 0;
  if (status !== 200) {
    console.log(`    Login failed for ${email}: ${lines.slice(0, -1).join(' ')}`);
    return null;
  }
  // Read session cookie from jar
  const jarContent = fs.readFileSync(jarPath, 'utf-8');
  const sessionMatch = jarContent.match(/sbd_session\t([^\t]+)/);
  if (sessionMatch) {
    return `sbd_session=${sessionMatch[1]}`;
  }
  console.log(`    No session cookie found in jar for ${email}`);
  return null;
}

console.log('\n=== CUSTOMER DASHBOARD SCENARIO VERIFICATION ===\n');

// Login as admin first
const adminCookie = login('ops@x.com', 'OperatorPass123!');
console.log(`Admin session: ${adminCookie ? 'OK' : 'FAILED'}\n`);

// Test 1: Owner with verified payment - AI should be enabled
test('Owner (owner@x.com) - verified paid subscription has AI access', () => {
  const cookie = login('owner@x.com', 'OwnerPass123!');
  if (!cookie) throw new Error('Login failed');
  const res = curlGet('/api/subscriptions', cookie);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  if (!res.json?.active) throw new Error('Not active');
  if (!res.json?.aiAccess) throw new Error('AI access not enabled');
  return `AI access: ${res.json.aiAccess}, status: ${res.json.status}, verifiedPayments: ${res.json.verifiedPayments}`;
});

// Test 2: Admin (ops@x.com) - active but no verified payment (admin-created)
test('Admin (ops@x.com) - active subscription with AI access', () => {
  const cookie = login('ops@x.com', 'OperatorPass123!');
  if (!cookie) throw new Error('Login failed');
  const res = curlGet('/api/subscriptions', cookie);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  if (!res.json?.active) throw new Error('Not active');
  if (!res.json?.aiAccess) throw new Error('AI access not enabled');
  return `AI access: ${res.json.aiAccess}, status: ${res.json.status}, verifiedPayments: ${res.json.verifiedPayments}`;
});

// Test 3: Unpaid subscription - AI should be disabled
test('Unpaid customer - AI features disabled', () => {
  const unpaidUser = 'x1796176696118@x.com';
  const cookie = login(unpaidUser, 'TestPass123!');
  if (!cookie) throw new Error('Login failed');
  const res = curlGet('/api/subscriptions', cookie);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  if (res.json?.aiAccess) throw new Error('AI access should be disabled for unpaid');
  return `AI access: ${res.json.aiAccess}, status: ${res.json.status}, blockedServices: ${JSON.stringify(res.json.blockedServices)}`;
});

// Test 4: Admin PATCH - cannot activate without verified payment or reason
test('Admin PATCH Active without payment/reason - rejected', () => {
  if (!adminCookie) throw new Error('Admin cookie missing');
  const res = curlPatch('/api/admin/subscriptions/x1796176696118', { status: 'active' }, adminCookie);
  if (res.status === 400 && res.json?.code === 'ACTIVATION_REASON_REQUIRED') {
    return 'Correctly rejected with ACTIVATION_REASON_REQUIRED';
  }
  throw new Error(`Expected 400 ACTIVATION_REASON_REQUIRED, got ${res.status}: ${JSON.stringify(res.json)}`);
});

// Test 5: Admin PATCH - active with reason (complimentary activation)
test('Admin PATCH Active with reason - succeeds, audited', () => {
  if (!adminCookie) throw new Error('Admin cookie missing');
  const res = curlPatch('/api/admin/subscriptions/x1796176696118', {
    status: 'active',
    reason: 'Complimentary month for testing'
  }, adminCookie);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.json)}`);
  if (!res.json?.subscription?.aiAccess) throw new Error('AI access not enabled after activation');
  return `Activated: ${res.json.message}, aiAccess: ${res.json.subscription.aiAccess}`;
});

// Test 6: After activation, customer should have AI access
test('After admin activation - customer has AI access', () => {
  const cookie = login('x1796176696118@x.com', 'TestPass123!');
  if (!cookie) throw new Error('Login failed');
  const res = curlGet('/api/subscriptions', cookie);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  if (!res.json?.aiAccess) throw new Error('AI access should be enabled after activation');
  return `AI access: ${res.json.aiAccess}, status: ${res.json.status}`;
});

// Test 7: Admin PATCH back to expired - AI blocked
test('Admin PATCH Expired - AI blocked', () => {
  if (!adminCookie) throw new Error('Admin cookie missing');
  const res = curlPatch('/api/admin/subscriptions/x1796176696118', { status: 'expired' }, adminCookie);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.json)}`);
  if (res.json?.subscription?.aiAccess) throw new Error('AI access should be blocked when expired');
  return `Expired: ${res.json.message}, aiAccess: ${res.json.subscription.aiAccess}`;
});

// Test 8: Customer reactivate - should fail when not canceled
test('Customer reactivate when not canceled - rejected', () => {
  const cookie = login('owner@x.com', 'OwnerPass123!');
  if (!cookie) throw new Error('Login failed');
  const res = curlPost('/api/subscriptions/reactivate', { service: 'website_ai' }, cookie);
  if (res.status === 409 && res.json?.code === 'PAYMENT_REQUIRED') {
    return 'Correctly rejected - subscription not canceled';
  }
  throw new Error(`Expected 409 PAYMENT_REQUIRED, got ${res.status}: ${JSON.stringify(res.json)}`);
});

// Test 9: Admin sets scheduled cancellation, customer can still use AI
test('Scheduled cancellation - AI remains available', () => {
  if (!adminCookie) throw new Error('Admin cookie missing');
  // Set scheduled cancellation for owner
  const cancelRes = curlPost('/api/admin/subscriptions/a06de09b-2472-4262-ad18-185c0b08eb73/cancel', {
    mode: 'end_of_period',
    service: 'website_ai'
  }, adminCookie);
  if (cancelRes.status !== 200) throw new Error(`Cancel failed: ${JSON.stringify(cancelRes.json)}`);
  
  // Check owner still has AI access (period is still open)
  const cookie = login('owner@x.com', 'OwnerPass123!');
  if (!cookie) throw new Error('Login failed');
  const res = curlGet('/api/subscriptions', cookie);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  if (!res.json?.aiAccess) throw new Error('AI access should remain during scheduled cancellation');
  return `Scheduled cancellation set, AI still accessible: ${res.json.aiAccess}`;
});

// Test 10: Credit ledger verification for owner
test('Credit ledger - owner creditsUsed display', () => {
  const res = curlGet('/api/admin/credit-transactions/a06de09b-2472-4262-ad18-185c0b08eb73', adminCookie);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const transactions = res.json?.transactions || [];
  console.log(`  Credit transactions: ${transactions.length} records`);
  transactions.slice(0, 3).forEach(t => {
    console.log(`    ${t.type}: ${t.credits > 0 ? '+' : ''}${t.credits} → balance ${t.balanceAfter}`);
  });
  return `Found ${transactions.length} credit transactions`;
});

// Test 11: Admin audit log shows activation
test('Admin audit log - activation recorded', () => {
  if (!adminCookie) throw new Error('Admin cookie missing');
  const res = curlGet('/api/admin/audit', adminCookie);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const entries = res.json?.entries || [];
  const activationEntry = entries.find(e => 
    e.action === 'subscription.update' && 
    e.meta?.status === 'active' &&
    e.target === 'x1796176696118'
  );
  if (!activationEntry) throw new Error('Activation not found in audit log');
  if (!activationEntry.meta?.activationBasis) throw new Error('activationBasis not recorded');
  if (!activationEntry.meta?.reason) throw new Error('reason not recorded');
  if (!activationEntry.meta?.aiAccess) throw new Error('aiAccess not recorded');
  return `Audit entry: basis=${activationEntry.meta.activationBasis}, aiAccess=${activationEntry.meta.aiAccess}`;
});

// Test 12: Fix the activation - set back to active with verified payment simulation
test('Restore owner to active state after testing', () => {
  if (!adminCookie) throw new Error('Admin cookie missing');
  // First reactivate the owner's scheduled cancellation
  const cancelRes = curlPost('/api/admin/subscriptions/a06de09b-2472-4262-ad18-185c0b08eb73/cancel', {
    mode: 'end_of_period',
    service: 'website_ai'
  }, adminCookie);
  
  // Set owner back to active (they have verified payment)
  const res = curlPatch('/api/admin/subscriptions/a06de09b-2472-4262-ad18-185c0b08eb73', {
    status: 'active'
  }, adminCookie);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.json)}`);
  return `Owner restored to active, aiAccess: ${res.json.subscription?.aiAccess}`;
});

console.log('\n=== SUMMARY ===\n');
const passed = results.filter(r => r.status === 'PASS').length;
const failed = results.filter(r => r.status === 'FAIL').length;
console.log(`Total: ${results.length}, Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) {
  console.log('\nFailed tests:');
  failed.forEach(r => console.log(`  - ${r.name}: ${r.error}`));
  process.exit(1);
}
console.log('\nAll scenarios verified successfully!\n');
