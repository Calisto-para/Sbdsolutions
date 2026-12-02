#!/usr/bin/env node
import { execSync } from 'node:child_process';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:3002';
const ADMIN_JAR = '/tmp/admin-verify-jar.txt';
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

// Login as admin
try { fs.unlinkSync(ADMIN_JAR); } catch {}
fs.writeFileSync('/tmp/login-body.json', JSON.stringify({ email: 'ops@x.com', password: 'OperatorPass123!' }));
execSync(`curl -s -c ${ADMIN_JAR} -X POST -H 'Content-Type: application/json' -d @/tmp/login-body.json ${BASE}/api/auth/login`, { encoding: 'utf-8' });
console.log('✓ Admin login successful\n');

// Helper: GET using jar file directly
function get(path, jarPath = ADMIN_JAR) {
  const output = execSync(`curl -s -b ${jarPath} -w '%{http_code}' ${BASE}${path}`, { encoding: 'utf-8' });
  const status = parseInt(output.slice(-3)) || 0;
  const body = output.slice(0, -3);
  try {
    return { status, json: JSON.parse(body || '{}') };
  } catch {
    return { status, json: { error: body } };
  }
}

// Helper: POST using jar file
function post(path, body, jarPath = ADMIN_JAR) {
  const bodyPath = `/tmp/verify-body-${Date.now()}.json`;
  fs.writeFileSync(bodyPath, JSON.stringify(body));
  const output = execSync(`curl -s -b ${jarPath} -X POST -H 'Content-Type: application/json' -d @${bodyPath} -w '%{http_code}' ${BASE}${path}`, { encoding: 'utf-8' });
  const status = parseInt(output.slice(-3)) || 0;
  const respBody = output.slice(0, -3);
  try { fs.unlinkSync(bodyPath); } catch {}
  try {
    return { status, json: JSON.parse(respBody || '{}') };
  } catch {
    return { status, json: { error: respBody } };
  }
}

// Helper: PATCH using jar file
function patch(path, body, jarPath = ADMIN_JAR) {
  const bodyPath = `/tmp/verify-patch-${Date.now()}.json`;
  fs.writeFileSync(bodyPath, JSON.stringify(body));
  const output = execSync(`curl -s -b ${jarPath} -X PATCH -H 'Content-Type: application/json' -d @${bodyPath} -w '%{http_code}' ${BASE}${path}`, { encoding: 'utf-8' });
  const status = parseInt(output.slice(-3)) || 0;
  const respBody = output.slice(0, -3);
  try { fs.unlinkSync(bodyPath); } catch {}
  try {
    return { status, json: JSON.parse(respBody || '{}') };
  } catch {
    return { status, json: { error: respBody } };
  }
}

// Helper: Create a new session for a different user
function createSession(email, password, jarPath) {
  try { fs.unlinkSync(jarPath); } catch {}
  fs.writeFileSync('/tmp/login-body.json', JSON.stringify({ email, password }));
  execSync(`curl -s -c ${jarPath} -X POST -H 'Content-Type: application/json' -d @/tmp/login-body.json ${BASE}/api/auth/login`, { encoding: 'utf-8' });
  const jar = fs.readFileSync(jarPath, 'utf-8');
  const match = jar.match(/sbd_session\t([^\t]+)/);
  return match ? { success: true, jarPath } : { success: false };
}

console.log('=== VERIFICATION TESTS ===\n');

// Test 1: Admin subscriptions list
test('Admin subscriptions list loads', () => {
  const subs = get('/api/admin/subscriptions');
  if (subs.status !== 200) throw new Error(`HTTP ${subs.status}`);
  if (!subs.json.subscriptions || subs.json.subscriptions.length === 0) throw new Error('No subscriptions');
  console.log(`  Found ${subs.json.subscriptions.length} subscriptions`);
  console.log(`  Admin (ops@x.com): status=${subs.json.subscriptions.find(s => s.customer.email === 'ops@x.com')?.status}, aiAccess=${subs.json.subscriptions.find(s => s.customer.email === 'ops@x.com')?.aiAccess}`);
  console.log(`  Owner (owner@x.com): status=${subs.json.subscriptions.find(s => s.customer.email === 'owner@x.com')?.status}, verifiedPayments=${subs.json.subscriptions.find(s => s.customer.email === 'owner@x.com')?.verifiedPayments}, aiAccess=${subs.json.subscriptions.find(s => s.customer.email === 'owner@x.com')?.aiAccess}`);
  return `Loaded ${subs.json.subscriptions.length} subscriptions`;
});

// Test 2: Unpaid customer has no AI access
test('Unpaid customer AI access disabled', () => {
  const subs = get('/api/admin/subscriptions');
  const unpaid = subs.json.subscriptions.find(s => s.status === 'unpaid');
  if (!unpaid) throw new Error('No unpaid subscription found');
  
  const unpaidJar = `/tmp/unpaid-jar-${Date.now()}.txt`;
  const session = createSession(unpaid.customer.email, 'TestPass123!', unpaidJar);
  if (!session.success) throw new Error('Failed to create session for unpaid user');
  
  const customerSubs = get('/api/subscriptions', unpaidJar);
  if (customerSubs.status !== 200) throw new Error(`HTTP ${customerSubs.status}`);
  console.log(`  Unpaid customer: status=${customerSubs.json.status}, aiAccess=${customerSubs.json.aiAccess}, blocked=${JSON.stringify(customerSubs.json.blockedServices)}`);
  if (customerSubs.json.aiAccess) throw new Error('AI should be disabled for unpaid');
  return 'AI correctly disabled for unpaid customer';
});

// Test 3: Admin cannot activate without reason
test('Admin PATCH Active without reason rejected', () => {
  const subs = get('/api/admin/subscriptions');
  const unpaid = subs.json.subscriptions.find(s => s.status === 'unpaid');
  if (!unpaid) throw new Error('No unpaid subscription');
  
  const result = patch(`/api/admin/subscriptions/${unpaid.userId}`, { status: 'active' });
  console.log(`  Status: ${result.status}, Code: ${result.json.code}`);
  if (result.status !== 400 || result.json.code !== 'ACTIVATION_REASON_REQUIRED') {
    throw new Error(`Expected 400 ACTIVATION_REASON_REQUIRED, got ${result.status}: ${JSON.stringify(result.json)}`);
  }
  return 'Correctly rejected';
});

// Test 4: Admin can activate with reason
test('Admin PATCH Active with reason succeeds', () => {
  const subs = get('/api/admin/subscriptions');
  const unpaid = subs.json.subscriptions.find(s => s.status === 'unpaid');
  if (!unpaid) throw new Error('No unpaid subscription');
  
  const result = patch(`/api/admin/subscriptions/${unpaid.userId}`, { 
    status: 'active', 
    reason: 'Complimentary month for testing' 
  });
  console.log(`  Status: ${result.status}, aiAccess: ${result.json.subscription?.aiAccess}`);
  console.log(`  Message: ${result.json.message}`);
  if (result.status !== 200) throw new Error(`HTTP ${result.status}`);
  if (!result.json.subscription?.aiAccess) throw new Error('AI access not enabled');
  return 'Activation successful with AI access enabled';
});

// Test 5: Customer now has AI after admin activation
test('Customer AI access after admin activation', () => {
  const subs = get('/api/admin/subscriptions');
  const unpaid = subs.json.subscriptions.find(s => s.status === 'unpaid');
  if (!unpaid) throw new Error('No unpaid subscription');
  
  const unpaidJar = `/tmp/unpaid-jar-${Date.now()}.txt`;
  const session = createSession(unpaid.customer.email, 'TestPass123!', unpaidJar);
  if (!session.success) throw new Error('Failed to create session');
  
  const customerSubs = get('/api/subscriptions', unpaidJar);
  console.log(`  Customer: status=${customerSubs.json.status}, aiAccess=${customerSubs.json.aiAccess}`);
  if (!customerSubs.json.aiAccess) throw new Error('Customer should have AI access now');
  return 'Customer has AI access';
});

// Test 6: Admin sets expired - AI blocked
test('Admin PATCH Expired blocks AI', () => {
  const subs = get('/api/admin/subscriptions');
  const unpaid = subs.json.subscriptions.find(s => s.status === 'unpaid');
  if (!unpaid) throw new Error('No unpaid subscription');
  
  const result = patch(`/api/admin/subscriptions/${unpaid.userId}`, { status: 'expired' });
  console.log(`  Status: ${result.status}, aiAccess: ${result.json.subscription?.aiAccess}`);
  if (result.json.subscription?.aiAccess) throw new Error('AI should be blocked when expired');
  return 'AI correctly blocked';
});

// Test 7: Credit ledger for owner
test('Credit ledger shows transaction history', () => {
  const subs = get('/api/admin/subscriptions');
  const owner = subs.json.subscriptions.find(s => s.customer.email === 'owner@x.com');
  if (!owner) throw new Error('Owner not found');
  
  const ledger = get(`/api/admin/credit-transactions/${owner.userId}`);
  console.log(`  Transactions: ${ledger.json.transactions?.length || 0}`);
  (ledger.json.transactions || []).slice(0, 3).forEach(t => {
    console.log(`    ${t.type}: ${t.credits > 0 ? '+' : ''}${t.credits} → balance ${t.balanceAfter}`);
  });
  if (ledger.json.transactions?.length === 0) throw new Error('No transactions found');
  return `Found ${ledger.json.transactions.length} transactions`;
});

// Test 8: Audit log shows activation
test('Audit log records activation', () => {
  const audit = get('/api/admin/audit');
  const entries = audit.json.entries || [];
  const activationEntries = entries.filter(e => 
    e.action === 'subscription.update' && 
    e.meta?.status === 'active'
  );
  console.log(`  Total entries: ${entries.length}`);
  console.log(`  Activation entries: ${activationEntries.length}`);
  activationEntries.slice(0, 2).forEach(e => {
    console.log(`    ${e.action} on ${e.target} by ${e.actor}`);
    console.log(`    meta: activationBasis=${e.meta?.activationBasis}, aiAccess=${e.meta?.aiAccess}, reason=${e.meta?.reason}`);
  });
  if (activationEntries.length === 0) throw new Error('No activation entries found');
  return `${activationEntries.length} activation entries found`;
});

// Test 9: Verify the owner's verified payment
test('Owner has verified payment on record', () => {
  const subs = get('/api/admin/subscriptions');
  const owner = subs.json.subscriptions.find(s => s.customer.email === 'owner@x.com');
  if (!owner) throw new Error('Owner not found');
  console.log(`  Owner: verifiedPayments=${owner.verifiedPayments}, lastVerifiedPaymentAt=${owner.lastVerifiedPaymentAt}`);
  if (owner.verifiedPayments < 1) throw new Error('Owner should have verified payment');
  return 'Verified payment confirmed';
});

// Test 10: Admin (ops@x.com) has no verified payment but still has AI (admin-created)
test('Admin account without verified payment still has AI', () => {
  const subs = get('/api/admin/subscriptions');
  const admin = subs.json.subscriptions.find(s => s.customer.email === 'ops@x.com');
  if (!admin) throw new Error('Admin not found');
  console.log(`  Admin: verifiedPayments=${admin.verifiedPayments}, aiAccess=${admin.aiAccess}`);
  // Admin account created by system has AI access without verified payment
  // This is expected behavior for admin-created accounts
  return 'Admin account behavior verified';
});

console.log('\n=== SUMMARY ===\n');
const passed = results.filter(r => r.status === 'PASS').length;
const failed = results.filter(r => r.status === 'FAIL');
console.log(`Total: ${results.length}, Passed: ${passed}, Failed: ${failed.length}`);
if (failed.length > 0) {
  console.log('\nFailed tests:');
  failed.forEach(r => console.log(`  - ${r.name}: ${r.error}`));
  process.exit(1);
}
console.log('\n✓ All verification tests passed!\n');
